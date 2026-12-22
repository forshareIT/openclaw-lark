import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cardkitMocks = vi.hoisted(() => ({
  createCardEntity: vi.fn(async (..._args: any[]) => 'card_queued_1'),
  sendCardByCardId: vi.fn(async (..._args: any[]) => ({ messageId: 'om_card_queued_1' })),
  updateCardKitElement: vi.fn(async (..._args: any[]) => {}),
  streamCardContent: vi.fn(async (..._args: any[]) => {}),
  setCardStreamingMode: vi.fn(async (..._args: any[]) => {}),
  updateCardKitCard: vi.fn(async (..._args: any[]) => {}),
}));

const typingMocks = vi.hoisted(() => ({
  addTypingIndicator: vi.fn(async (..._args: any[]) => ({ messageId: 'om_q_1706', reactionId: 'typing_react_1' })),
  removeTypingIndicator: vi.fn(async (..._args: any[]) => {}),
}));

vi.mock('../src/card/cardkit', () => cardkitMocks);
vi.mock('../src/messaging/outbound/typing', () => typingMocks);

vi.mock('../src/messaging/outbound/send', () => ({
  sendCardFeishu: vi.fn(async () => ({ messageId: 'om_im_fallback_1' })),
  updateCardFeishu: vi.fn(async () => {}),
  sendMessageFeishu: vi.fn(async () => ({ messageId: 'om_text_1' })),
  sendMarkdownCardFeishu: vi.fn(async () => ({ messageId: 'om_md_1' })),
}));

vi.mock('../src/core/lark-logger', () => ({
  larkLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  _resetChatQueueState,
  cancelActiveDispatchersForRecall,
  getActiveDispatcher,
  recordRecalledMessage,
  registerActiveDispatcher,
  unregisterActiveDispatcher,
} from '../src/channel/chat-queue';
import {
  StreamingCardController,
  _resetActiveControllerRegistryForTesting,
  resolveActiveController,
  routeAgentEventToActiveController,
  routeLlmMetricsToActiveController,
  routeToolHookToActiveController,
} from '../src/card/streaming-card-controller';
import { createFeishuReplyDispatcher } from '../src/card/reply-dispatcher';
import { LarkClient } from '../src/core/lark-client';
import { QUEUED_FOLLOWUP_STATUS_TEXT } from '../src/card/reply-dispatcher-types';

function makeController(overrides: Record<string, unknown> = {}) {
  return new StreamingCardController({
    cfg: { channels: { feishu: {} } },
    accountId: 'bill-sentinel',
    chatId: 'oc_topic_group',
    agentId: 'bill-sentinel',
    sessionKey: 'agent:bill-sentinel:feishu:group:oc_topic_group:thread:omt_1846205',
    replyToMessageId: 'om_new_question',
    replyInThread: true,
    progressDisplay: 'live-and-collapsed',
    nativeProgress: true,
    bufferFinalUntilComplete: true,
    toolUseDisplay: { mode: 'compact', showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    resolvedFooter: {
      status: true,
      elapsed: true,
      tokens: true,
      cache: true,
      context: true,
      model: true,
      sessionId: true,
    },
    completionGuard: { enabled: false },
    ...overrides,
  } as any);
}

describe('Queued followup streaming card lifecycle & multi-entry recall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T17:06:37.000+08:00'));
    _resetChatQueueState();
    _resetActiveControllerRegistryForTesting();
  });

  afterEach(() => {
    _resetChatQueueState();
    _resetActiveControllerRegistryForTesting();
    vi.useRealTimers();
  });

  it('shows queued placeholder card isolated from ongoing background run, then activates into full streaming card on run start', async () => {
    const sessionKey = 'agent:bill-sentinel:feishu:group:oc_topic_group:thread:omt_1846205';
    const ctrl: any = makeController({ sessionKey, replyToMessageId: 'om_q_1706' });

    // 1. New question enters queued followup while background run `run-bg-1` is busy on the same sessionKey.
    await ctrl.enterQueuedFollowup();

    expect(cardkitMocks.createCardEntity).toHaveBeenCalledOnce();
    const createdCard = (cardkitMocks.createCardEntity.mock.calls[0]?.[0] as any)?.card;
    const statusEl = createdCard?.body?.elements?.find((el: any) => el.element_id === 'native_status');
    expect(statusEl?.content).toBe(QUEUED_FOLLOWUP_STATUS_TEXT);
    expect(cardkitMocks.sendCardByCardId).toHaveBeenCalledWith(
      expect.objectContaining({
        replyToMessageId: 'om_q_1706',
        replyInThread: true,
      }),
    );

    // 2. While waiting in queue (even if background run rotates to a brand-new runId after controller construction),
    // background run events MUST NOT hijack this queued card, and resolveActiveController MUST return undefined
    // so the background run can still emit its own background-task completion card cleanly.
    vi.setSystemTime(new Date('2026-12-22T17:08:00.000+08:00'));
    expect(
      routeLlmMetricsToActiveController(
        'input',
        { runId: 'run-bg-rotated', provider: 'ark-google', model: 'gemini-4-neon', sessionId: 'sess-bg' },
        { agentId: 'bill-sentinel', sessionKey, sessionId: 'sess-bg' },
      ),
    ).toBe(false);
    expect(
      routeToolHookToActiveController(
        'start',
        { runId: 'run-bg-rotated', toolName: 'exec', toolCallId: 'call_bg_1', params: { command: 'sleep 1' } },
        { sessionKey },
      ),
    ).toBe(false);
    expect(resolveActiveController({ runId: 'run-bg-rotated', sessionKey, channelId: 'feishu' })).toBeUndefined();
    expect(ctrl.agentRunId).toBeNull();

    // 3. Background run finishes at 17:08:47 and OpenClaw activates the queued followup turn with `run-followup-aa7`.
    vi.setSystemTime(new Date('2026-12-22T17:08:47.000+08:00'));
    await ctrl.activateQueuedFollowupRun('run-followup-aa7', sessionKey);

    expect(ctrl.agentRunId).toBe('run-followup-aa7');
    expect(resolveActiveController({ runId: 'run-followup-aa7', sessionKey, channelId: 'feishu' })).toBe(ctrl);
    expect(cardkitMocks.updateCardKitElement).toHaveBeenCalledWith(
      expect.objectContaining({
        elementId: 'native_status',
        element: expect.objectContaining({
          content: expect.stringContaining('正在处理请求…'),
        }),
      }),
    );

    // 4. Tool & LLM events for `run-followup-aa7` now route directly into this card just like a normal first-class turn.
    vi.setSystemTime(new Date('2026-12-22T17:09:05.000+08:00'));
    expect(
      routeLlmMetricsToActiveController(
        'input',
        { runId: 'run-followup-aa7', provider: 'ark-google', model: 'gemini-4-neon', sessionId: 'sess-1' },
        { agentId: 'bill-sentinel', sessionKey, sessionId: 'sess-1' },
      ),
    ).toBe(true);
    expect(
      routeAgentEventToActiveController({
        runId: 'run-followup-aa7',
        sessionKey,
        stream: 'tool',
        data: { phase: 'start', name: 'exec', toolCallId: 'call_f_1', args: { cmd: 'echo inspect-task' } },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    // 5. Turn completes at 17:09:20 (33s after activation, NOT 2m43s including queue wait) and updates SAME CardKit card.
    vi.setSystemTime(new Date('2026-12-22T17:09:20.000+08:00'));
    await ctrl.onDeliver({ text: '是的，234939108 仅做了实例迁移重建，没有重新编译。' }, 'final');
    ctrl.markFullyComplete();
    const idlePromise = ctrl.onIdle();
    await vi.advanceTimersByTimeAsync(10);
    await idlePromise;

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledOnce();
    const finalCard = (cardkitMocks.updateCardKitCard.mock.calls[0]?.[0] as any)?.card;
    const serialized = JSON.stringify(finalCard);
    expect(serialized).toContain('234939108 仅做了实例迁移重建');
    expect(serialized).not.toContain('后台任务追踪');
    expect(serialized).toContain('33.0s');
    expect(ctrl.currentPhase).toBe('completed');
  });

  it('cleanly closes queued placeholder card with notice on queue-cap drop or collect coalescing', async () => {
    const ctrl: any = makeController({ replyToMessageId: 'om_q_dropped' });
    await ctrl.enterQueuedFollowup();

    const finalizePromise = ctrl.finalizeQueuedFollowupNotice(
      '当前话题排队消息已满，这条请求未被执行，请稍后重新发送。',
    );
    await vi.advanceTimersByTimeAsync(10);
    await finalizePromise;

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledOnce();
    const finalCard = (cardkitMocks.updateCardKitCard.mock.calls[0]?.[0] as any)?.card;
    const serialized = JSON.stringify(finalCard);
    expect(serialized).toContain('当前话题排队消息已满');
    expect(ctrl.currentPhase).toBe('completed');
  });

  it('tracks multiple active and queued dispatchers on the same queueKey so recall cancels the exact queued message', () => {
    const key = 'bill-sentinel:oc_topic_group:thread:omt_1846205';
    const runningAbort = new AbortController();
    const runningSuppress = vi.fn();
    const runningEntry = {
      accountId: 'bill-sentinel',
      chatId: 'oc_topic_group',
      sourceMessageId: 'om_running_1',
      rootMessageId: 'om_root',
      threadId: 'omt_1846205',
      requesterId: 'ou_user_a',
      isQueuedFollowup: false,
      suppressDelivery: runningSuppress,
      abortCard: vi.fn(async () => {}),
      abortController: runningAbort,
    };

    const queued1Abort = new AbortController();
    const queued1Suppress = vi.fn();
    const queued1Entry = {
      accountId: 'bill-sentinel',
      chatId: 'oc_topic_group',
      sourceMessageId: 'om_queued_1',
      rootMessageId: 'om_root',
      threadId: 'omt_1846205',
      requesterId: 'ou_user_b',
      isQueuedFollowup: true,
      suppressDelivery: queued1Suppress,
      abortCard: vi.fn(async () => {}),
      abortController: queued1Abort,
    };

    const queued2Abort = new AbortController();
    const queued2Suppress = vi.fn();
    const queued2Entry = {
      accountId: 'bill-sentinel',
      chatId: 'oc_topic_group',
      sourceMessageId: 'om_queued_2',
      rootMessageId: 'om_root',
      threadId: 'omt_1846205',
      requesterId: 'ou_user_b',
      isQueuedFollowup: true,
      suppressDelivery: queued2Suppress,
      abortCard: vi.fn(async () => {}),
      abortController: queued2Abort,
    };

    expect(registerActiveDispatcher(key, runningEntry)).toBe(true);
    expect(registerActiveDispatcher(key, queued1Entry)).toBe(true);
    expect(registerActiveDispatcher(key, queued2Entry)).toBe(true);

    // getActiveDispatcher prefers the currently running entry over queued followups.
    expect(getActiveDispatcher(key)).toBe(runningEntry);

    // Recalling om_queued_2 cancels ONLY om_queued_2 (returns 1), leaving runningEntry and om_queued_1 intact.
    recordRecalledMessage({ accountId: 'bill-sentinel', chatId: 'oc_topic_group', messageId: 'om_queued_2' });
    expect(
      cancelActiveDispatchersForRecall({
        accountId: 'bill-sentinel',
        chatId: 'oc_topic_group',
        messageId: 'om_queued_2',
      }),
    ).toBe(1);
    expect(queued2Abort.signal.aborted).toBe(true);
    expect(queued2Suppress).toHaveBeenCalledWith('source_message_recalled');
    expect(runningAbort.signal.aborted).toBe(false);
    expect(queued1Abort.signal.aborted).toBe(false);

    // Unregistering runningEntry leaves queued1Entry reachable for /stop or recall.
    unregisterActiveDispatcher(key, runningEntry);
    expect(getActiveDispatcher(key)).toBe(queued1Entry);

    // Recalling the topic root cancels remaining queued1Entry as well.
    expect(
      cancelActiveDispatchersForRecall({
        accountId: 'bill-sentinel',
        chatId: 'oc_topic_group',
        messageId: 'om_root',
      }),
    ).toBe(1);
    expect(queued1Abort.signal.aborted).toBe(true);
    expect(getActiveDispatcher(key)).toBeUndefined();
  });

  it('re-arms typing and finalizes CardKit card through createFeishuReplyDispatcher after initial deferred onIdle', async () => {
    vi.useRealTimers();
    let capturedOnIdle: (() => unknown) | undefined;
    LarkClient.setRuntime({
      channel: {
        text: {
          resolveTextChunkLimit: () => 4000,
          resolveChunkMode: () => 'length',
          chunkTextWithMode: (t: string) => [t],
        },
        reply: {
          resolveHumanDelayConfig: () => undefined,
          createReplyDispatcherWithTyping: (opts: any) => {
            capturedOnIdle = opts.onIdle;
            return {
              dispatcher: {
                waitForIdle: async () => {},
                markComplete: () => {
                  void opts.onIdle?.();
                },
              },
              replyOptions: {},
              markDispatchIdle: () => {
                void opts.onIdle?.();
              },
            };
          },
        },
      },
    } as any);

    const res = createFeishuReplyDispatcher({
      cfg: { channels: { feishu: { streaming: true, replyMode: 'streaming' } } } as any,
      agentId: 'bill-sentinel',
      sessionKey: 'agent:bill-sentinel:feishu:group:oc_topic_group:thread:omt_1846205',
      chatId: 'oc_topic_group',
      replyToMessageId: 'om_q_e2e_1',
      accountId: 'bill-sentinel',
      chatType: 'group',
      replyInThread: true,
      threadId: 'omt_1846205',
      sourceMessageId: 'om_q_e2e_1',
      sourceText: '这个工单重新编译了吗？',
      requesterId: 'ou_user_1',
      feedbackEligible: false,
      toolUseDisplay: { mode: 'compact', showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    });

    // 1. Enter queued followup and simulate withReplyDispatcher's initial markComplete/onIdle (dispatchFullyComplete=false).
    await res.enterQueuedFollowup?.();
    capturedOnIdle?.();
    expect(cardkitMocks.createCardEntity).toHaveBeenCalledOnce();
    expect(cardkitMocks.updateCardKitCard).not.toHaveBeenCalled();

    // 2. Activate queued followup when previous run completes: typing restarts cleanly.
    await res.activateQueuedFollowup?.({
      runId: 'run-e2e-followup-1',
      sessionKey: 'agent:bill-sentinel:feishu:group:oc_topic_group:thread:omt_1846205',
    });
    expect(typingMocks.addTypingIndicator).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'om_q_e2e_1' }),
    );

    // 3. Deliver final payload, markFullyComplete, and markDispatchIdle: finalizes SAME CardKit card and removes typing.
    await res.deliverQueuedFollowupPayload?.(
      { text: '没有重新编译，仅做了实例重建。' },
      { kind: 'final' },
    );
    res.markFullyComplete();
    await res.markDispatchIdle();

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledOnce();
    const finalCard = (cardkitMocks.updateCardKitCard.mock.calls[0]?.[0] as any)?.card;
    expect(JSON.stringify(finalCard)).toContain('没有重新编译，仅做了实例重建。');
    expect(typingMocks.removeTypingIndicator).toHaveBeenCalledOnce();
  });
});
