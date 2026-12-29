// 自动循环 Agent 运行时
//
// 设计借鉴自 DeepSeek Harness 的核心结论：
//   「内核只负责一次 run 的正确执行与终止；跨轮的自动延续由一个外部驱动器负责，
//     它往对话里追加一条带 source 标记的 user 消息。」
//
// V2 相比 V1 的关键变更：
//   - 删除用户可见的「Loop 开关」。自动延续是默认行为，不需要用户选。
//   - 延续信号不再靠模型输出 [LOOP_DONE] 之类的魔法字符串，
//     而是靠数据结构：**没有工具调用 = 本轮结束**。
//   - 预算用「软上限 + 无进展检测」，而不是固定轮次熔断。

import type { AgentEvent, LoopBudget, LoopState, StopReason } from '@/core/types';
import type { WireMessage, WireTool, WireToolCall } from '@/llm/types';
import { logError } from '@/core/log';
import { estimateMessagesTokens, estimateTools, recentContext, type CompactResult } from './context';
import {
  classifyToolResult,
  DEFAULT_EVICTION,
  releaseText,
  tombstoneMessage,
  type EvictionPolicy,
  type ResourceLedger,
} from './resources';
import { ContextOverflowError } from '@/llm/types';
import { streamAgentTurn, type NetworkRecovery } from './network_recovery';
import type { LlmProtocol } from '@/core/types';
import { conflicts, type Footprint } from './tool_conflict';
import {
  decideExtension,
  DEFAULT_EXTENSION_POLICY,
  type ExtensionPolicy,
  type ExtensionReasonCode,
} from './budget';

/** 工具执行结果：多出来的 images 是给「看得见图」的模型的（见 acceptsImages） */
export interface ToolOutcome {
  ok: boolean;
  content: string;
  images?: string[];
}

export interface AgentConfig {
  networkRecovery?: NetworkRecovery;
  onRequestStart?: () => void;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  maxOutputTokens: number;
  systemPrompt: string;
  /** 提供给模型的工具 */
  tools: WireTool[];
  /**
   * 动态取工具（可选）。
   * 有它时每轮都调用，用于「运行中新增工具」的场景 ——
   * MCP 服务器被 Agent 判断为可用后激活，下一步就能看到它的工具。
   */
  getTools?: () => WireTool[];
  /** 工具执行器：由 ToolRegistry 提供 */
  executeTool: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<ToolOutcome>;
  /** 预算 */
  budget?: Partial<LoopBudget>;
  /**
   * 上下文压缩回调：把消息列表压到目标 token 以内。
   * 返回结果里带统计，loop 会推 `compact` 事件给 UI。
   */
  compact?: (
    messages: WireMessage[],
    targetTokens: number,
  ) => Promise<CompactResult>;
  /** 上下文窗口，用于判断何时压缩 */
  contextWindow?: number;
  /**
   * 资源账本：技能正文 / 大工具输出进入上下文时记账，
   * 每轮开头按「闲置 + 压力」策略定点释放（墓碑化）。
   */
  ledger?: ResourceLedger;
  /** 淘汰策略覆盖（默认见 resources.ts 的 DEFAULT_EVICTION） */
  eviction?: Partial<EvictionPolicy>;
  /**
   * 账本块里追加的行。MCP 激活状态这类成本在 tools 数组里、不在消息里，
   * 由调用方自己算好传进来。
   */
  resourceExtra?: (turn: number) => string[];
  /**
   * 轮次基准：这条会话在之前几条用户消息里已经跑过多少轮。
   *
   * 账本记的是「几轮没用」，而这个计数必须跨消息连续 —— 每条用户消息
   * 都是一次新的 runAgent，state.turn 会从 1 数起，不加上基准的话
   * 跨消息的闲置淘汰永远不会触发（资源只会在单次 run 内被回收）。
   */
  turnBase?: number;
  /**
   * 资源被释放时的回调：把新内容同步到调用方的持久副本。
   *
   * loop 只改自己手里的 messages；如果调用方另外存了一份（比如为了跨消息
   * 回填历史），不同步的话下一条消息又会把全文塞回来，释放就白做了。
   */
  onEvict?: (callId: string, tombstone: string) => void;
  /**
   * 判断某个工具是否需要人工确认。
   * 手动模式下由 UI 传入，一般接 ToolRegistry.requiresApproval。
   */
  needsApproval?: (name: string) => boolean;
  /**
   * 这个调用要碰哪些资源 —— 同轮并发的冲突判定依据（见 tool_conflict.ts）。
   * 两个调用只有「撞上同一个资源且有写」时才不能并行；不传则一律按独占处理（保守默认）。
   */
  footprintOf?: (name: string, args: Record<string, unknown>) => Footprint;
  /**
   * 模型支持图片输入（视觉）吗？
   *
   * false（默认）时工具产出的图片一律不进上下文 —— 纯文本模型看不懂，
   * 塞进去只是白烧 token。true 时会把截图/生成图作为一条 user 消息
   * （带 images）插在对应 tool 消息后面，由各协议的序列化器转成多模态格式。
   */
  acceptsImages?: boolean;
  /**
   * 同轮并发上限，默认 8。
   *
   * 为什么是 8：一次画 10 张图实际就是 8 + 2 两批，等待时间从 10 倍压到 2 倍左右；
   * 再往上调收益很小，反而容易撞上游网关的并发限流（429 会让整轮重试得更慢）。
   */
  toolConcurrency?: number;
  /**
   * 请求用户确认。返回 true 表示允许执行。
   * 未提供时按「拒绝」处理 —— 宁可不动，也不要在没人看着的时候写盘。
   */
  requestApproval?: (
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ) => Promise<boolean>;
}

const DEFAULT_BUDGET: LoopBudget = {
  // 一次 run 的软上限。到了先看有没有进展再决定是否续期。
  //
  // 时长给的 2 小时是「不打扰用户」的量级：绝大多数任务在这之内结束，
  // 真跑超了会自动续期到硬天花板（8 小时）而不会中断。
  maxTurns: 400,
  maxToolCalls: 2000,
  // token 不设成限制项：它是累计消耗，和「干了多久」不成比例。
  // 一个几百轮的重构累计轻松过千万 token，但上下文占用一直由压缩控制着。
  maxTokens: 20_000_000,
  maxDurationMs: 2 * 60 * 60 * 1000,
  noProgressLimit: 3,
};
/**
 * 自动循环。
 *
 * 一次 run = 若干轮（turn）。每轮：
 *   1. 必要时压缩上下文
 *   2. 流式调用 LLM
 *   3. 有 tool_calls → 执行 → 下一轮
 *   4. 无 tool_calls → 本轮结束
 *
 * 结束后由 shouldContinue 决定是否自动开下一轮（即 DSH 的 goal round 语义）。
 * 默认实现：没有未完成目标时不再续，避免无人值守地烧钱。
 */
// ───────────────────────────── 预告未执行检测 ─────────────────────────────
//
// 模型常见行为：干到一半写一句「现在查看实际成品。」然后停住 ——
// 它把「宣告下一步」当成了「已经做完」。而循环以「本轮无工具调用」
// 作为唯一的完成信号，于是就正常收尾了，用户看到的是活干到一半没了。
//
// 提示词里已经要求它别这样，但约束不住。所以在循环层面兜一层：
// 检测到这种「第一人称的将来时动作句」就追加一条用户消息催它执行。
// 必须限次，否则会出现「预告 → 被催 → 再预告」的死循环。

/** 结尾像是在说「我接下来要去做 X」而不是「做完了」 */
// 必须出现在句子开头（允许很短的引导语）才算预告。
// 不加这个锚定的话，「脚本现在运行得很稳定」这种陈述也会命中 ——
// 主语不是说话人，不是预告。测试里就是这么抓出来的。
const PENDING_INTENT_RE =
  /^\s*(好的|那么|那|嗯|然后|所以)?[，,]?\s*(现在|接下来|下一步|马上|下面|随后)[，,]?\s*(我|让我|我们)?\s*(去|来|开始|查看|读取|执行|生成|运行|写|检查|验证|渲染|确认)/;

export function looksLikePendingIntent(text: string): boolean {
  const tail = text.trim().slice(-200);
  if (!tail) return false;
  // 只认最后一句：中间出现的「现在去…」可能是回顾
  const lastLine = tail.split(/[。！？\n]/).filter((x) => x.trim() !== '').pop() ?? tail;
  return PENDING_INTENT_RE.test(lastLine);
}

/** 催执行的提示。要求它立刻动手，不许再复述计划。 */
const NUDGE_TEXT =
  '你上一条回复说了接下来要做什么，但这一轮没有调用任何工具，任务并没有完成。' +
  '请立刻调用相应工具把它做掉，不要在回复里重复计划，也不要输出收尾语。';

/** 一次运行最多催几次 */
const MAX_INTENT_NUDGES = 2;

/**
 * 「没有进展 / 空回复」时的重试次数。
 *
 * 真实事故：连续 3 轮工具都失败（pnpm install 退出码 1 → pnpm approve-builds 超时
 * → pnpm typecheck 退出码 1）后，循环以 `no_progress` 静默收场 —— 不发任何事件，
 * 界面上什么都不显示，看起来就是「Agent 毫无征兆地停了」，用户根本不知道发生了什么，
 * 也没有地方点「继续」。
 *
 * 现在这种局面先给模型 3 次机会：把失败摘要喂回去，让它诊断原因、换一种做法；
 * 3 次都救不回来才报错收场 —— 那时 UI 会显示错误条 + 「继续」按钮
 * （和网络失败同一套），用户看得到原因，也能接着做。
 */
const MAX_STALL_RETRIES = 3;

/**
 * 上下文压缩的触发线 / 目标线（占模型上下文窗口的比例）。
 *
 * 原来硬编码 0.75 → 0.35。默认模型卡窗口 1,000,000，0.75 就是 750k：
 * 日志实测会话常年顶着 40–57 万 token 在跑 —— 每条请求都为几百 token 的增量
 * 重发整段 prompt。降到 0.5 触发、0.3 收尾，别让这种体量变成常态。
 */
const COMPACT_TRIGGER_RATIO = 0.5;
const COMPACT_TARGET_RATIO = 0.3;
/**
 * 压缩失败后的冷却：失败后跳过接下来 2 个 turn 的压缩尝试（第 3 个 turn 再试）。
 *
 * 触发线是 50%，压不下就每轮都超线 —— 以前失败一次，下一轮立刻又发一条
 * ~50 万 token 的摘要请求（2026-12-21 20:38 / 20:39 就连续两轮各撞一次，第三次才成功）。
 * 空回复有随机性，隔两轮再试足够；别每轮都打一条大请求。
 */
const COMPACT_FAIL_COOLDOWN_TURNS = 2;

/**
 * 账本快照（「当前占着哪些重型内容」）消息的抬头。
 *
 * 它是追加进历史的一条 user 消息，写明「不用回复」，免得模型把这份自动状态
 * 当成用户的话来答应一声。
 */
const LEDGER_SNAPSHOT_PREFIX = '[自动状态快照 · 不用回复] 你当前占着这些重型内容：';

/** 卡住时的催办提示：把失败摘要告诉它，要求换办法而不是原样重试 */
function stallNudge(errors: string[], attempt: number): string {
  const lines = [
    `<stall_retry attempt="${attempt}">`,
    '你已经连续几轮没有任何进展：刚才的工具调用都失败了，或者没有产出新东西。',
  ];
  if (errors.length > 0) {
    lines.push('最近几次失败：');
    for (const e of errors.slice(-3)) lines.push(`- ${e}`);
  }
  lines.push(
    '',
    '先别原样重试上一条命令。请先诊断失败原因（读报错、看文件、检查环境），',
    '然后换一种做法继续；确实做不下去就直接说明卡在哪里、需要用户做什么。',
    '</stall_retry>',
  );
  return lines.join('\n');
}

/** 重试用完仍无进展时，给 UI 的错误文案（会被 classifyLlmError 归到 stalled） */
function stallErrorText(errors: string[]): string {
  const last = errors[errors.length - 1];
  const head = `没有进展：连续几轮工具都失败或没有产出，已自动重试 ${MAX_STALL_RETRIES} 次仍未成功。`;
  // 没有工具失败记录时别瞎写「最后一次失败」——
  // 这种多半是模型回了空内容 / 没调工具（比如 max_tokens 被压得太小）。
  if (!last) return `${head}最近几轮没有工具失败——多半是模型回了空内容或没调工具。`;
  return `${head}最后一次失败：${last}`;
}

/** 把一条工具结果压成一行人话（重试提示 / 错误条里用） */
function summarizeToolFailure(name: string, content: string): string {
  const raw = (content ?? '').trim();
  let s = raw;
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const bits: string[] = [];
    if (typeof j.error === 'string') bits.push(j.error);
    if (typeof j.message === 'string') bits.push(j.message);
    if (typeof j.exit_code === 'number' && j.exit_code !== 0) bits.push(`exit ${j.exit_code}`);
    if (j.timed_out === true) bits.push('超时');
    const err = typeof j.stderr === 'string' ? j.stderr.trim() : '';
    const out = typeof j.stdout === 'string' ? j.stdout.trim() : '';
    const tail = (err || out)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join(' | ');
    if (bits.length > 0 || tail) s = [...bits, tail].filter(Boolean).join(' · ');
  } catch {
    /* 不是 JSON 就用原文 */
  }
  s = s.replace(/\s+/g, ' ').trim();
  return `${name}: ${s.slice(0, 220)}`;
}

export async function* runAgent(
  config: AgentConfig,
  initialMessages: WireMessage[],
  opts: {
    signal: AbortSignal;
    /** 自动延续判定：返回 true 则开新的一轮 run */
    shouldContinue?: (state: LoopState) => Promise<boolean> | boolean;
    /** 生成延续提示词 */
    continuationPrompt?: (round: number) => string;
    /** 预算续期策略，默认见 DEFAULT_EXTENSION_POLICY */
    extensionPolicy?: ExtensionPolicy;
    /** 自动续期开关，默认 true */
    autoExtend?: boolean;
    /**
     * 任务进行中的「插话」通道。
     *
     * Agent 在跑的时候用户还能补充内容（像跟正在画画的人说话）。
     * UI 把消息塞进队列，loop 在下一轮请求前取走 —— 不是打断当前请求，
     * 而是让它出现在下一次上下文里。
     */
    /**
     * `has` 用来在不消费队列的前提下问一句「还有没有补充」——
     * 模型准备收尾（本轮没有工具调用）时要靠它决定「还能不能再跑一轮」。
     */
    inbox?: { drain(): WireMessage[]; has?(): boolean };
    /** 每次发生预算续期时回调，便于 UI 提示用户 */
    onExtend?: (info: {
      reasonCode: ExtensionReasonCode;
      reasonParams?: Record<string, string | number>;
      budget: LoopBudget;
    }) => void;
  },
): AsyncGenerator<AgentEvent> {
  let budget: LoopBudget = { ...DEFAULT_BUDGET, ...config.budget };
  /** 已催办次数 */
  let intentNudges = 0;
  /** 「没有进展 / 空回复」已重试次数（有进展就清零） */
  let stallRetries = 0;
  /** 最近一次失败的工具摘要（喂给重试提示 / 错误条） */
  let lastFailures: string[] = [];
  const policy = opts.extensionPolicy ?? DEFAULT_EXTENSION_POLICY;
  const autoExtend = opts.autoExtend ?? true;
  /** 账本用的绝对轮次 = 本 run 内的轮次 + 之前的累计 */
  const turnBase = config.turnBase ?? 0;
  const absTurn = () => turnBase + state.turn;
  // ── 注入 system prompt ──
  //
  // 之前这里只声明了 config.systemPrompt 却从没用过：桌面主对话、API 桥、
  // 子 Agent 三处的角色设定与工作区信息全部没送达模型（只有 onlineBridge
  // 自己手动塞了一条）。现在统一在这里注入一次。
  // 幂等：内容相同就不重复插（避免调用方也手动插时出现两份）。
  const messages: WireMessage[] = [...initialMessages];
  const persona = (config.systemPrompt ?? '').trim();
  if (persona) {
    const first = messages[0];
    if (!(first && first.role === 'system' && (first.content ?? '').trim() === persona)) {
      messages.unshift({ role: 'system', content: persona });
    }
  }

  const state: LoopState = {
    turn: 0,
    toolCallCount: 0,
    tokensUsed: 0,
    // 上下文占用 = 最近一次请求实际塞进窗口的 token 数。
    // 和 tokensUsed（整轮累计消耗）不是一回事：压缩之后这个会回落，
    // 累计值只增不减。进度条该看的是前者。
    lastPromptTokens: 0,
    startedAt: Date.now(),
    noProgressStreak: 0,
  };

  // 重复调用检测：规范化签名 -> 连续次数
  const repeatTracker = new Map<string, number>();
  let lastSignature = '';

  let round = 0;
  /** 压缩冷却到哪个 turn 为止（state.turn 超过它才再尝试压缩） */
  let compactBlockedUntilTurn = 0;
  let retryInputLimit: number | undefined;
  const previousEffects = new Map<string, ToolOutcome>();
  /** 上一次追加进历史的账本快照文本 —— 一样就不再追加（避免历史里堆满重复快照） */
  let ledgerSnapshot = '';

  for (;;) {
    round++;
    let stopReason: StopReason | null = null;
    let finalText = '';

    // ───────────── 一轮 run 的循环 ─────────────
    for (;;) {
      if (opts.signal.aborted) {
        stopReason = 'user_cancelled';
        break;
      }

      // 预算检查。
      //
      // 这里是 V1 痛点的修复点：旧实现一撞上限就硬停，用户得手动说"继续"。
      // 新实现在撞上限时先问 decideExtension —— 有进展就续期并继续跑，
      // 只有「无进展」或「已到硬天花板」才真的停。
      const hitTurns = state.turn >= budget.maxTurns;
      const hitToolCalls = state.toolCallCount >= budget.maxToolCalls;
      const hitTokens = state.tokensUsed >= budget.maxTokens;
      const hitDuration = Date.now() - state.startedAt >= budget.maxDurationMs;

      if (hitTurns || hitToolCalls || hitTokens || hitDuration) {
        const decision = autoExtend
          ? decideExtension(state, budget, Date.now(), policy)
          : {
              extend: false as const,
              reasonCode: 'auto_disabled' as const,
              reason: 'auto extend disabled',
              budget,
              dimensions: [] as never[],
            };

        if (decision.extend) {
          budget = decision.budget;
          opts.onExtend?.({
            reasonCode: decision.reasonCode,
            reasonParams: decision.reasonParams,
            budget,
          });
          yield {
            type: 'budget_extended',
            reasonCode: decision.reasonCode,
            reasonParams: decision.reasonParams,
            budget,
          };
          // 续期后不 break，继续往下跑本轮
        } else {
          stopReason = hitTurns
            ? 'max_turns'
            : hitToolCalls
              ? 'max_tool_calls'
              : hitTokens
                ? 'token_budget'
                : 'time_budget';
          break;
        }
      }

      state.turn++;
      yield { type: 'turn_start', turn: state.turn };

      // 账本块（"当前占着哪些重型内容"）不在这里拼 —— 它拼进 system 会让第 0 条
      // 每轮都变，前缀缓存整条作废。改到请求的最末尾当临时消息，见下面的 outbound。
      //
      // 任务进行中的补充：在下一轮请求前并进上下文
      if (opts.inbox) {
        const injected = opts.inbox.drain();
        if (injected.length > 0) {
          messages.push(...injected);
          yield {
            type: 'injected',
            count: injected.length,
            texts: injected.map((m) => m.content ?? ''),
          };
        }
      }

      // ── 定点释放 ──
      //
      // 放在 compaction 之前：释放是零成本、可逆的（墓碑里写着"需要时重读"），
      // 能省多少算多少；只有释放完还超 COMPACT_TRIGGER_RATIO（50%）才轮到 compaction 花钱压。
      const ledger = config.ledger;
      if (ledger) {
        const evPolicy: EvictionPolicy = { ...DEFAULT_EVICTION, ...config.eviction };
        const ctxNow = estimateMessagesTokens(messages);
        const plan = ledger.plan({
          turn: absTurn(),
          contextTokens: ctxNow,
          contextWindow: config.contextWindow ?? 128_000,
          policy: evPolicy,
        });
        if (plan.length > 0) {
          const released: Array<{ id: string; label: string; tokens: number; reason: string }> = [];
          let saved = 0;
          for (const item of plan) {
            const found = ledger.snapshot().find((e) => e.id === item.id);
            const callId = found?.callId ?? '';
            const idx = callId
              ? messages.findIndex((m) => m.role === 'tool' && m.toolCallId === callId)
              : -1;
            const target = idx >= 0 ? messages[idx] : undefined;
            if (found && target) {
              // 技能正文默认压成「标题 + 开头一段」（保留骨架），
              // 其它大输出直接墓碑 —— 具体由 policy.mode 决定
              const text = releaseText(found, evPolicy, target.content);
              messages[idx] = tombstoneMessage(target, text);
              config.onEvict?.(callId, text);
              ledger.markReleased(item.id);
              saved += Math.max(0, item.tokens - 20);
              released.push(item);
            } else {
              // 消息已经被压缩掉了，账本跟着清
              ledger.forget(item.id);
            }
          }
          if (released.length > 0) {
            yield { type: 'evict', released, saved };
          }
        }
      }

      // 账本快照（「当前占着哪些重型内容」）：**内容变了才往历史末尾追加一条**，
      // 绝不改写前面的消息。
      //
      // 以前它每轮重算并拼进 messages[0] 的 system（还带「最后使用：N 轮前」）：
      // 第 0 条一变，提供方的前缀缓存整条作废 —— 40 万 token 每轮按全价重算。
      // 改成追加式以后，历史只增不改：前缀永远能命中，模型看到的最后一条快照
      // 就是最新的那份。
      if (config.ledger && persona) {
        const block = config.ledger.render(config.resourceExtra?.(absTurn()) ?? []);
        if (block && block !== ledgerSnapshot) {
          ledgerSnapshot = block;
          messages.push({
            role: 'user', synthetic: true,
            content: `${LEDGER_SNAPSHOT_PREFIX}\n${block}`,
          });
        }
      }

      // 上下文压缩：超过窗口的 COMPACT_TRIGGER_RATIO 就压缩。
      //
      // 原来是 0.75 —— 默认模型卡 1M 窗口时等于 750k，会话常年顶在 40–57 万 token
      // 之间跑（日志实测）。每条请求都为那点增量重发整段，缓存即便命中也吃得凶，
      // 不命中就是天价。压到 0.5 触发、压到 0.3。
      let estimated = estimateMessagesTokens(messages);
      const window = config.contextWindow || 128_000;
      const tools = config.getTools ? config.getTools() : config.tools;
      const toolTokens = estimateTools(tools);
      // 给协议开销和估算误差留 15%。允许动态降低输出，不让大输出设置挤掉全部输入。
      const available = Math.floor(window * 0.85) - toolTokens;
      const reserve = Math.min(config.maxOutputTokens, Math.floor(window * 0.1));
      const inputLimit = Math.min(available - reserve, retryInputLimit ?? Infinity);
      if (
        config.compact &&
        retryInputLimit === undefined &&
        (estimated + toolTokens > window * COMPACT_TRIGGER_RATIO || estimated > inputLimit) &&
        inputLimit > 0 &&
        state.turn > compactBlockedUntilTurn
      ) {
        try {
          const target = Math.min(inputLimit, Math.floor(window * COMPACT_TARGET_RATIO));
          const res = await config.compact(messages, target);
          if (res.dropped > 0) {
            messages.length = 0;
            messages.push(...res.messages);
            estimated = estimateMessagesTokens(messages);
            // 压缩把历史换成了摘要 —— 快照消息可能一起没了，下一轮重新追加一份
            ledgerSnapshot = '';
            yield {
              type: 'compact',
              dropped: res.dropped,
              before: res.before,
              after: res.after,
            };
          }
        } catch (e) {
          if (opts.signal.aborted || (e instanceof Error && e.name === 'AbortError')) {
            stopReason = 'user_cancelled';
            break;
          }
          // 摘要失败仍需经过下方的本地预算检查。
          compactBlockedUntilTurn = state.turn + COMPACT_FAIL_COOLDOWN_TURNS;
          logError(
            'agent',
            `上下文压缩失败（估算 ${estimated} tok，窗口 ${window}）：${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        }
      }

      if (opts.signal.aborted) {
        stopReason = 'user_cancelled';
        break;
      }
      const before = estimated;
      let outbound = messages;
      if (before > inputLimit) {
        try {
          outbound = recentContext(messages, inputLimit, Math.floor(window * COMPACT_TARGET_RATIO));
        } catch (err) {
          yield { type: 'error', message: err instanceof Error ? err.message : String(err) };
          stopReason = 'error';
          break;
        }
      }
      const after = outbound === messages ? before : estimateMessagesTokens(outbound);
      const output = Math.min(config.maxOutputTokens, available - after,
        retryInputLimit === undefined ? Infinity : Math.max(1, reserve));
      if (after > inputLimit || !(output > 0)) {
        yield { type: 'error', message: '上下文超限，请检查模型窗口、工具数量和最新消息长度' };
        stopReason = 'error';
        break;
      }
      if (outbound !== messages) {
        yield { type: 'compact', localOnly: true, before, after,
          dropped: Math.max(0, messages.length - outbound.length + 1) };
      }
      let text = '';
      const attempt = { recovered: false };
      let toolCalls: WireToolCall[] = [];

      try {
        config.onRequestStart?.();
        const recovery = config.networkRecovery;
        for await (const ev of streamAgentTurn({
          protocol: config.protocol,
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          modelId: config.modelId,
          messages: outbound,
          tools,
          maxOutputTokens: output,
          signal: opts.signal,
        }, recovery && { ...recovery, onReconnect: () => {
          attempt.recovered = true;
          recovery.onReconnect();
        } }, available - after)) {
          if (ev.type === 'text') {
            text += ev.text;
            yield { type: 'token', text: ev.text };
          } else if (ev.type === 'reasoning') {
            yield { type: 'reasoning', text: ev.text };
          } else {
            toolCalls = ev.toolCalls;
            state.tokensUsed += ev.promptTokens + ev.completionTokens;
            if (ev.promptTokens > 0) state.lastPromptTokens = ev.promptTokens;
            state.lastCacheReadTokens = ev.cacheReadTokens ?? 0;
            state.lastCacheWriteTokens = ev.cacheWriteTokens ?? 0;
            yield {
              type: 'usage',
              promptTokens: ev.promptTokens,
              completionTokens: ev.completionTokens,
              cacheReadTokens: ev.cacheReadTokens,
              cacheWriteTokens: ev.cacheWriteTokens,
            };
          }
        }
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        if (opts.signal.aborted || e.name === 'AbortError') {
          stopReason = 'user_cancelled';
          break;
        }
        // 实际分词可能高于估算。只允许一次严格缩小的重试，绝不原样循环。
        if (e instanceof ContextOverflowError && retryInputLimit === undefined) {
          retryInputLimit = Math.floor(after / 2);
          state.turn--;
          continue;
        }
        yield { type: 'error', message: e.message };
        stopReason = 'error';
        break;
      }

      retryInputLimit = undefined;
      // 多轮（含被催办的情况）把叙述拼起来，否则后面的轮次会覆盖前面的
      if (text.trim() !== '') {
        finalText = finalText ? `${finalText}\n\n${text}` : text;
      }

      // 写入 assistant 消息
      messages.push({
        role: 'assistant',
        content: text,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      });

      // 无工具调用 = 本轮结束（这是唯一的"完成"信号）
      if (toolCalls.length === 0) {
        // 空回复：既没说话也没调工具 —— 这不是「完成」，是模型卡住了。
        // 以前这里直接以 completed 收场，界面上就是一条空消息，同样属于
        // 「毫无征兆地停了」。按 stall 重试处理：催它一次，3 次不行就报错。
        if (!text.trim()) {
          if (stallRetries < MAX_STALL_RETRIES) {
            stallRetries++;
            state.noProgressStreak = Math.max(0, budget.noProgressLimit - 1);
            messages.push({ role: 'user', synthetic: true, content: stallNudge(lastFailures, stallRetries) });
            yield { type: 'turn_end', turn: state.turn, hasToolCalls: false, nudged: true };
            continue;
          }
          yield { type: 'error', message: stallErrorText(lastFailures) };
          stopReason = 'error';
          break;
        }

        // 但用户可能刚好在这一轮里插了话。
        //
        // 之前这种情况要等整个 run 结束后才由 UI 重新发一条消息 ——
        // 用户看到的是「我说了，它没理我」。既然补充内容本来就在上下文里加一条，
        // 这里直接把队列并进来、再跑一轮，模型当轮就能按新要求调整。
        if (opts.inbox?.has?.()) {
          const late = opts.inbox.drain();
          if (late.length > 0) {
            messages.push(...late);
            yield {
              type: 'injected',
              count: late.length,
              texts: late.map((m) => m.content ?? ''),
            };
            yield { type: 'turn_end', turn: state.turn, hasToolCalls: false };
            continue;
          }
        }

        // 但先排除「说要做、没真做」的情况：推它一把继续干。
        // 不占用用户输入，纯内部续跑；有次数上限，不会无限循环。
        if (
          intentNudges < MAX_INTENT_NUDGES &&
          looksLikePendingIntent(text) &&
          state.turn < budget.maxTurns
        ) {
          intentNudges++;
          messages.push({ role: 'user', synthetic: true, content: NUDGE_TEXT });
          yield { type: 'turn_end', turn: state.turn, hasToolCalls: false, nudged: true };
          continue;
        }

        yield { type: 'turn_end', turn: state.turn, hasToolCalls: false };

        yield {
          type: 'budget',
          used: {
            turns: state.turn,
            toolCalls: state.toolCallCount,
            tokens: state.tokensUsed,
            promptTokens: state.lastPromptTokens,
            cacheReadTokens: state.lastCacheReadTokens ?? 0,
            cacheWriteTokens: state.lastCacheWriteTokens ?? 0,
            durationMs: Date.now() - state.startedAt,
          },
          limit: {
            maxTurns: budget.maxTurns,
            maxToolCalls: budget.maxToolCalls,
            maxTokens: budget.maxTokens,
            maxDurationMs: budget.maxDurationMs,
            contextWindow: config.contextWindow ?? 128_000,
          },
        };
        stopReason = 'completed';
        break;
      }

      yield { type: 'turn_end', turn: state.turn, hasToolCalls: true };

      yield {
          type: 'budget',
          used: {
            turns: state.turn,
            toolCalls: state.toolCallCount,
            tokens: state.tokensUsed,
            promptTokens: state.lastPromptTokens,
            cacheReadTokens: state.lastCacheReadTokens ?? 0,
            cacheWriteTokens: state.lastCacheWriteTokens ?? 0,
            durationMs: Date.now() - state.startedAt,
          },
          limit: {
            maxTurns: budget.maxTurns,
            maxToolCalls: budget.maxToolCalls,
            maxTokens: budget.maxTokens,
            maxDurationMs: budget.maxDurationMs,
            contextWindow: config.contextWindow ?? 128_000,
          },
        };

      // ───── 执行工具 ─────
      //
      // 三段式，和原来「一个 for 循环串到底」的区别就是中间那段：
      //   1. 按原顺序解析参数、广播 tool_start（先把所有卡片立起来）
      //   2. 需要人工确认的逐个问（人一次只能回答一个问题）
      //   3. 剩下的执行：**可并发的一组一起跑**，独占的一个一个跑
      //
      // 为什么要并发：模型经常一口气发 10 个 generate_image / 20 个 fs_read，
      // 它们互不依赖。原来串行执行，10 张图就是 10 倍等待。
      // 为什么结果仍按原顺序写回：OpenAI / Anthropic 都要求 tool 消息与
      // tool_calls 顺序一一对应，乱序会让下一轮请求直接报非法序列。
      interface ToolJob {
        call: WireToolCall;
        args: Record<string, unknown>;
        result?: ToolOutcome;
        durationMs: number;
        started?: boolean;
        delivered?: boolean;
      }

      const jobs: ToolJob[] = [];
      const effectKey = (job: ToolJob) => JSON.stringify([job.call.name, job.args]);
      for (const call of toolCalls) {
        if (opts.signal.aborted) break;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.arguments) as Record<string, unknown>;
        } catch {
          args = { _raw: call.arguments };
        }
        yield { type: 'tool_start', callId: call.id, name: call.name, args };
        jobs.push({ call, args, durationMs: 0 });
      }

      // ── 手动模式：需要确认的工具先停下来问用户 ──
      //
      // 这是安全边界：写文件、删文件、执行命令这类不可逆操作，
      // 在手动模式下必须有人点过「允许」才能真正跑。
      // 拒绝时把拒绝结果当作工具失败喂回给模型，让它自己调整策略，
      // 而不是直接中断整个任务。
      for (const job of jobs) {
        if (opts.signal.aborted) break;
        // 仅在断线恢复的首个工具批次去重，不影响正常轮次主动重复操作。
        const prior = attempt.recovered ? previousEffects.get(effectKey(job)) : undefined;
        if (prior) {
          job.result = prior;
          yield { type: 'tool_result', callId: job.call.id, name: job.call.name,
            result: prior.content, ok: prior.ok, durationMs: 0 };
          continue;
        }
        if (!config.needsApproval?.(job.call.name)) continue;

        yield {
          type: 'approval_request',
          callId: job.call.id,
          name: job.call.name,
          args: job.args,
        };

        let allowed = false;
        try {
          allowed = await (
            config.requestApproval?.(job.call.id, job.call.name, job.args) ?? false
          );
        } catch {
          allowed = false;
        }

        if (opts.signal.aborted) break;
        if (!allowed) {
          job.result = {
            ok: false,
            content: JSON.stringify({
              error: 'USER_REJECTED',
              message: '用户拒绝执行这个操作，请不要重试，改用其他方式或直接说明原因。',
            }),
          };
          // 拒绝也要给界面上那张卡一个结论，否则它一直停在"运行中"
          yield {
            type: 'tool_result',
            callId: job.call.id,
            name: job.call.name,
            result: job.result.content,
            ok: false,
            durationMs: 0,
          };
        }
      }

      // ── 执行（可并发的一组一起跑） ──
      const limit = Math.max(1, config.toolConcurrency ?? 8);
      // 没有足迹函数就按独占处理（保守：不知道它会动什么，就当它什么都会动）
      const fpOf = (j: ToolJob): Footprint =>
        config.footprintOf?.(j.call.name, j.args) ?? { uses: [], exclusive: true };
      const queued = jobs.filter((j) => !j.result);

      const runJob = async (job: ToolJob): Promise<void> => {
        const started = Date.now();
        try {
          job.result = await config.executeTool(job.call.name, job.args, opts.signal);
        } catch (err) {
          job.result = { ok: false, content: `工具执行异常：${String(err)}` };
        }
        job.durationMs = Date.now() - started;
      };

      /**
       * 并发池（滑动窗口 + 资源冲突），每项完成立刻推 `tool_result`
       * （结果不按完成顺序写回上下文，但界面上谁先回来谁先亮）。
       *
       * 调度规则只有一条：**只要不冲突、且并发数没到上限，就能一起跑**。
       *   - 谁先跑完谁出队，队列里换上去下一个「不冲突」的立刻补位（不等整批）；
       *   - 跟手上正在跑的那些冲突的，就留在队列里等 —— 但只要它后面有不冲突的，
       *     后面那个可以先上（不因为队头在等就把整个队列堵死）；
       *   - 独占的（shell_exec / 任意脚本 / 未知工具）：跟谁冲突，只能等别人全跑完、
       *     自己一个人跑，跑完才放别人进（它要看到确定的前后状态）。
       */
      const runPool = async function* (list: ToolJob[]): AsyncGenerator<AgentEvent> {
        /** 还没跑的（保持原顺序，只做取用：谁都可以先启动） */
        const pending = list.map((job) => ({ job, fp: fpOf(job) }));
        /** 正在跑的：job → 足迹（用来判断新来的和它冲不冲突） */
        const active = new Map<ToolJob, Footprint>();
        const finished: ToolJob[] = [];
        let wake: (() => void) | null = null;

        /** 起一个任务；跑完进 finished 队列并叫醒等待者 */
        const start = (job: ToolJob, fp: Footprint): void => {
          job.started = true;
          active.set(job, fp);
          void (async () => {
            await runJob(job);
            // 停止后外部工具可能仍有迟到结果，不能推给下一次运行。
            if (opts.signal.aborted) return;
            active.delete(job);
            finished.push(job);
            wake?.();
            wake = null;
          })();
        };

        // 条件里必须带上 finished：最后一个任务跑完时 pending 已经空了、active 也空了，
        // 但它的结果还在 finished 队列里等着被推出去（少了这一项，最后一个结果就丢了）
        while (pending.length > 0 || active.size > 0 || finished.length > 0) {
          // ── 补位：扫一遍队列，能上的（空位 + 不冲突）立刻上 ──
          for (let i = 0; i < pending.length && active.size < limit && !opts.signal.aborted; ) {
            const next = pending[i]!;
            let blocked = false;
            for (const [, other] of active) {
              if (conflicts(next.fp, other)) {
                blocked = true;
                break;
              }
            }
            if (blocked) {
              i += 1; // 跟手上冲突 → 留着等，先看后面有没有不冲突的
              continue;
            }
            pending.splice(i, 1);
            start(next.job, next.fp);
          }

          if (finished.length === 0) {
            if (active.size === 0 || opts.signal.aborted) break;
            // 同时等工具完成和用户停止。即使工具忽略 AbortSignal 也能退出。
            await new Promise<void>((resolve) => {
              const resume = () => {
                opts.signal.removeEventListener('abort', resume);
                wake = null;
                resolve();
              };
              wake = resume;
              opts.signal.addEventListener('abort', resume, { once: true });
            });
            continue;
          }

          const job = finished.shift()!;
          const result = job.result!;
          job.delivered = true;
          yield {
            type: 'tool_result',
            callId: job.call.id,
            name: job.call.name,
            result: result.content,
            ok: result.ok,
            durationMs: job.durationMs,
          };
        }
      };

      yield* runPool(queued);
      if (opts.signal.aborted) {
        // 只补齐已展示但没有交付结果的卡片。记录中断，避免继续时误判为成功。
        for (const job of queued) {
          if (job.delivered) continue;
          yield {
            type: 'tool_result', callId: job.call.id, name: job.call.name,
            result: job.started
              ? '用户已停止等待，已请求取消。外部操作可能仍在执行，请先核实状态再决定是否重试。'
              : '用户已停止，此工具未执行。',
            ok: false, cancelled: true, durationMs: job.durationMs,
          };
        }
        stopReason = 'user_cancelled';
        break;
      }
      previousEffects.clear();

      // ── 按原顺序记账、写回上下文 ──
      let progressed = false;
      const failures: string[] = [];
      for (const job of jobs) {
        const result = job.result;
        if (!result) continue; // 被中断、还没轮到的
        if (config.networkRecovery && result.ok) {
          const fp = fpOf(job);
          if (fp.exclusive || fp.uses.some(u => u.mode === 'write')) {
            previousEffects.set(effectKey(job), result);
          }
        }

        state.toolCallCount++;
        if (!result.ok) failures.push(summarizeToolFailure(job.call.name, result.content));
        messages.push({
          role: 'tool',
          content: result.content,
          toolCallId: job.call.id,
        });

        // 模型支持图片时，工具产出的图（截图 / 生成图）真的进上下文：
        // 作为紧跟着的一条 user 消息（带 images），各协议各自转成多模态格式。
        // 纯文本模型直接不塞 —— 它看不懂图，只会白烧 token。
        if (result.images?.length && config.acceptsImages) {
          messages.push({
            role: 'user', synthetic: true,
            content: `（${job.call.name} 返回的图片，共 ${result.images.length} 张 —— 直接看图上有什么）`,
            images: result.images,
          });
        }

        // 记账：技能正文、大输出这类"可重新获取"的重型内容
        if (config.ledger && result.ok) {
          const entry = classifyToolResult(
            { name: job.call.name, args: job.args, content: result.content, ok: result.ok },
            job.call.id,
          );
          if (entry) {
            config.ledger.register({ ...entry, loadedTurn: absTurn() });
          }
        }

        // 进展判定：工具成功且结果不是重复的，算有进展
        const sig = callSignature(job.call.name, job.args);
        if (sig === lastSignature) {
          const n = (repeatTracker.get(sig) ?? 1) + 1;
          repeatTracker.set(sig, n);
        } else {
          repeatTracker.set(sig, 1);
          lastSignature = sig;
          if (result.ok) progressed = true;
        }
      }
      if (failures.length > 0) lastFailures = failures;

      // 无进展检测：连续 N 轮既没成功工具、也没产生新签名
      if (progressed) {
        state.noProgressStreak = 0;
        stallRetries = 0;
        // 有进展就把旧的失败记录清掉 —— 不然 10 分钟前的一条 ParserError
        // 会被当成「最后一次失败」写进后面的 stall 报错，把人往错的方向带。
        lastFailures = [];
      } else {
        state.noProgressStreak++;
        if (state.noProgressStreak >= budget.noProgressLimit) {
          // 先别急着静默收场：给模型 3 次「诊断 + 换办法」的机会。
          // 3 次都救不回来才报错 —— 报错会走 UI 的错误条（带「继续」按钮）。
          if (stallRetries < MAX_STALL_RETRIES) {
            stallRetries++;
            state.noProgressStreak = Math.max(0, budget.noProgressLimit - 1);
            messages.push({ role: 'user', synthetic: true, content: stallNudge(lastFailures, stallRetries) });
            continue;
          }
          yield { type: 'error', message: stallErrorText(lastFailures) };
          stopReason = 'error';
          break;
        }
      }
    }

    // ───────────── 一轮 run 结束 ─────────────
    if (!stopReason) stopReason = 'completed';
    yield { type: 'done', reason: stopReason, finalText };

    if (stopReason !== 'completed') break;
    if (opts.signal.aborted) break;

    // 自动延续判定（DSH 的 goal round 语义）
    const cont = opts.shouldContinue ? await opts.shouldContinue(state) : false;
    if (!cont) break;

    const prompt = opts.continuationPrompt?.(round + 1) ?? defaultContinuation(round + 1);
    messages.push({ role: 'user', synthetic: true, content: prompt });
  }
}

function defaultContinuation(round: number): string {
  return [
    `<auto_continue round="${round}">`,
    '上一轮已结束，但任务可能尚未完成。请检查：',
    '1. 是否还有未完成的子步骤？',
    '2. 是否有未验证的产出？',
    '如果任务确实已经全部完成，直接简短说明结论即可，不要再调用工具。',
    '如果需要继续，请直接继续下一步操作。',
    '</auto_continue>',
  ].join('\n');
}

/** 工具调用签名：参数深度排序后序列化，顺序不同不算重复 */
function callSignature(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(canonicalize(args))}`;
}

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) out[k] = canonicalize(obj[k]);
    return out;
  }
  return v;
}
