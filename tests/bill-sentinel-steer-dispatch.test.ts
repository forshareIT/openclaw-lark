import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  buildDispatchContextMock,
  createFeishuReplyDispatcherMock,
  dispatchReplyFromConfigMock,
  dispatchSystemCommandMock,
  registerActiveDispatcherMock,
  unregisterActiveDispatcherMock,
  addReactionFeishuMock,
} = vi.hoisted(() => ({
  buildDispatchContextMock: vi.fn(),
  createFeishuReplyDispatcherMock: vi.fn(),
  dispatchReplyFromConfigMock: vi.fn(),
  dispatchSystemCommandMock: vi.fn(),
  registerActiveDispatcherMock: vi.fn((..._args: any[]) => true),
  unregisterActiveDispatcherMock: vi.fn((..._args: any[]) => {}),
  addReactionFeishuMock: vi.fn(async (..._args: any[]) => ({ reactionId: 'react_1' })),
}));

vi.mock('../src/messaging/inbound/dispatch-context', () => ({
  buildDispatchContext: buildDispatchContextMock,
  enqueueDispatchSystemEvent: vi.fn(),
  resolveThreadSessionKey: vi.fn(),
}));

vi.mock('../src/messaging/inbound/dispatch-builders', () => ({
  buildMessageBody: vi.fn(() => 'message-body'),
  buildEnvelopeWithHistory: vi.fn(() => ({ combinedBody: 'combined-body', historyKey: undefined })),
  buildBodyForAgent: vi.fn(() => 'body-for-agent'),
  buildInboundPayload: vi.fn(() => ({ kind: 'ctx-payload' })),
  buildFeishuIdentityFields: vi.fn(() => ({})),
  buildFeishuGroupSystemPrompt: vi.fn(() => undefined),
}));

vi.mock('../src/card/tool-use-config', () => ({
  resolveToolUseDisplayConfigAsync: vi.fn(async () => ({
    mode: 'compact',
    showToolUse: true,
    showToolResultDetails: false,
    showFullPaths: false,
  })),
}));

vi.mock('../src/card/reply-dispatcher', () => ({
  createFeishuReplyDispatcher: createFeishuReplyDispatcherMock,
}));

vi.mock('../src/channel/chat-queue', () => ({
  buildQueueKey: vi.fn(() => 'queue-key'),
  registerActiveDispatcher: registerActiveDispatcherMock,
  isRecalledMessageOrTopic: vi.fn(() => false),
  threadScopedKey: vi.fn(() => 'thread-key'),
  unregisterActiveDispatcher: unregisterActiveDispatcherMock,
}));

vi.mock('../src/messaging/outbound/reactions', () => ({
  FeishuEmoji: { GET: 'Get' },
  addReactionFeishu: addReactionFeishuMock,
}));

vi.mock('../src/messaging/inbound/dispatch-commands', () => ({
  dispatchPermissionNotification: vi.fn(),
  dispatchSystemCommand: dispatchSystemCommandMock,
}));

vi.mock('../src/core/chat-info-cache', () => ({
  isThreadCapableGroup: vi.fn(async () => false),
  injectLarkClient: vi.fn(),
}));

vi.mock('../src/core/targets', () => ({
  encodeFeishuRouteTarget: vi.fn(),
  normalizeMessageId: (id?: string) => id,
}));

vi.mock('../src/messaging/outbound/send', () => ({
  buildI18nMarkdownCard: vi.fn(),
  sendCardFeishu: vi.fn(),
  sendMessageFeishu: vi.fn(),
}));

vi.mock('../src/commands/doctor', () => ({ runFeishuDoctorI18n: vi.fn() }));
vi.mock('../src/commands/auth', () => ({ runFeishuAuthI18n: vi.fn() }));
vi.mock('../src/commands/index', () => ({ getFeishuHelpI18n: vi.fn(), runFeishuStartI18n: vi.fn() }));
vi.mock('../src/messaging/inbound/mention', () => ({ mentionedBot: vi.fn(() => false) }));
vi.mock('../src/messaging/inbound/gate', () => ({ resolveRespondToMentionAll: vi.fn(() => false) }));
vi.mock('../src/core/lark-logger', () => ({ larkLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../src/core/lark-ticket', () => ({ ticketElapsed: () => 1 }));

import { dispatchToAgent } from '../src/messaging/inbound/dispatch';

function makeContext(content: string, commandAuthorized: boolean | undefined = true) {
  const dc = {
    ctx: {
      chatId: 'oc_1',
      messageId: 'om_1',
      senderId: 'ou_user_1',
      senderName: 'Alice',
      content,
      chatType: 'p2p',
      mentions: [],
      resources: [],
      contentType: 'text',
      mentionAll: false,
      rawMessage: {},
      rawSender: {},
    },
    accountScopedCfg: {},
    account: { accountId: 'bill-sentinel', enabled: true, brand: 'feishu', config: {} },
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    log: vi.fn(),
    error: vi.fn(),
    core: {
      channel: {
        commands: {
          isControlCommandMessage: vi.fn(() => true),
        },
        reply: {
          withReplyDispatcher: vi.fn(async ({ run }: { run: () => Promise<void> }) => run()),
          dispatchReplyFromConfig: dispatchReplyFromConfigMock,
        },
      },
    },
    isGroup: false,
    isThread: false,
    feishuFrom: 'feishu:ou_user_1',
    feishuTo: 'user:ou_user_1',
    envelopeFrom: 'ou_user_1',
    envelopeOptions: {},
    commandAuthorized,
    route: {
      sessionKey: 'agent:main:feishu:direct:ou_user_1',
      agentId: 'main',
      channel: 'feishu',
      accountId: 'bill-sentinel',
    },
  };
  return dc;
}

describe('dispatchToAgent /steer and /btw channel selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createFeishuReplyDispatcherMock.mockReturnValue({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle: vi.fn(async () => {}),
      markFullyComplete: vi.fn(),
      abortCard: vi.fn(async () => {}),
      suppressDelivery: vi.fn(),
    });
    dispatchReplyFromConfigMock.mockResolvedValue({ queuedFinal: false, counts: { final: 1 } });
  });

  it('uses plain-text system-command path for active-run /steer on control lane (no competing card)', async () => {
    const dc = makeContext('/steer 先别查别的，直接查 RDS');
    buildDispatchContextMock.mockReturnValue(dc);

    await dispatchToAgent({
      ctx: dc.ctx as never,
      mediaPayload: {},
      account: dc.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'control',
    });

    expect(dispatchSystemCommandMock).toHaveBeenCalledOnce();
    expect(createFeishuReplyDispatcherMock).not.toHaveBeenCalled();
  });

  it('uses streaming-card normal dispatch for authorized idle /steer with body on main lane', async () => {
    const dc = makeContext('/steer 直接查 RDS 表结构');
    buildDispatchContextMock.mockReturnValue(dc);

    await dispatchToAgent({
      ctx: dc.ctx as never,
      mediaPayload: {},
      account: dc.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });

    expect(createFeishuReplyDispatcherMock).toHaveBeenCalledOnce();
    expect(dispatchReplyFromConfigMock).toHaveBeenCalledOnce();
    expect(dispatchSystemCommandMock).not.toHaveBeenCalled();
  });

  it('keeps bare /steer and unauthorized /steer on plain-text system-command path', async () => {
    const bare = makeContext('/steer');
    buildDispatchContextMock.mockReturnValue(bare);
    await dispatchToAgent({
      ctx: bare.ctx as never,
      mediaPayload: {},
      account: bare.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'control',
    });
    expect(dispatchSystemCommandMock).toHaveBeenCalledTimes(1);
    expect(createFeishuReplyDispatcherMock).not.toHaveBeenCalled();

    const unauth = makeContext('/steer 越权指令', false);
    buildDispatchContextMock.mockReturnValue(unauth);
    await dispatchToAgent({
      ctx: unauth.ctx as never,
      mediaPayload: {},
      account: unauth.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: false,
      inboundQueueLane: 'main',
    });
    expect(dispatchSystemCommandMock).toHaveBeenCalledTimes(2);
    expect(createFeishuReplyDispatcherMock).not.toHaveBeenCalled();
  });

  it('keeps /btw on plain-text system-command path on btw lane', async () => {
    const btw = makeContext('/btw 你现在用的模型是什么名字?');
    buildDispatchContextMock.mockReturnValue(btw);

    await dispatchToAgent({
      ctx: btw.ctx as never,
      mediaPayload: {},
      account: btw.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'btw',
    });

    expect(dispatchSystemCommandMock).toHaveBeenCalledOnce();
    expect(createFeishuReplyDispatcherMock).not.toHaveBeenCalled();
  });

  it('suppresses competing card delivery and adds steer ack reaction when normal dispatch is deferred (steer)', async () => {
    const suppressDelivery = vi.fn();
    const markFullyComplete = vi.fn();
    const markDispatchIdle = vi.fn(async () => {});
    const enterQueuedFollowup = vi.fn(async () => {});
    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle,
      markFullyComplete,
      abortCard: vi.fn(async () => {}),
      suppressDelivery,
      enterQueuedFollowup,
      activateQueuedFollowup: vi.fn(async () => {}),
      deliverQueuedFollowupPayload: vi.fn(async () => {}),
    });
    dispatchReplyFromConfigMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: 'steer',
    });

    const dc = makeContext('babi_data.tag_object_info');
    dc.ctx.messageId = 'om_x100b7d979777913ce87dd9f6a31773a';
    dc.core.channel.commands.isControlCommandMessage = vi.fn(() => false);
    buildDispatchContextMock.mockReturnValue(dc);

    await dispatchToAgent({
      ctx: dc.ctx as never,
      mediaPayload: {},
      account: dc.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });

    expect(registerActiveDispatcherMock).toHaveBeenCalledWith(
      'queue-key',
      expect.objectContaining({ requesterId: 'ou_user_1' }),
    );
    expect(suppressDelivery).toHaveBeenCalledWith('deferred_to_active_run:steer');
    expect(enterQueuedFollowup).not.toHaveBeenCalled();
    expect(markFullyComplete).not.toHaveBeenCalled();
    expect(markDispatchIdle).toHaveBeenCalledOnce();
    expect(unregisterActiveDispatcherMock).toHaveBeenCalledOnce();
    expect(addReactionFeishuMock).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'om_x100b7d979777913ce87dd9f6a31773a',
        emojiType: 'Get',
      }),
    );
  });

  it('retains streaming card ownership across queued followup wait -> activation -> final completion', async () => {
    const suppressDelivery = vi.fn();
    const markFullyComplete = vi.fn();
    const markDispatchIdle = vi.fn(async () => {});
    const waitForIdle = vi.fn(async () => {});
    const enterQueuedFollowup = vi.fn(async () => {});
    const activateQueuedFollowup = vi.fn(async () => {});
    const deliverQueuedFollowupPayload = vi.fn(async () => {});
    const dropQueuedFollowup = vi.fn(async () => {});

    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle },
      replyOptions: {},
      markDispatchIdle,
      markFullyComplete,
      abortCard: vi.fn(async () => {}),
      suppressDelivery,
      enterQueuedFollowup,
      activateQueuedFollowup,
      deliverQueuedFollowupPayload,
      failQueuedFollowup: vi.fn(async () => {}),
      dropQueuedFollowup,
    });

    let capturedReplyOptions: any;
    dispatchReplyFromConfigMock.mockImplementationOnce(async ({ replyOptions }: any) => {
      capturedReplyOptions = replyOptions;
      return {
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        deferredToActiveRun: 'followup',
      };
    });

    const dc = makeContext('这个工单也没有重新编译吧？');
    dc.core.channel.commands.isControlCommandMessage = vi.fn(() => false);
    buildDispatchContextMock.mockReturnValue(dc);

    await dispatchToAgent({
      ctx: dc.ctx as never,
      mediaPayload: {},
      account: dc.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });

    // While waiting in queue: card enters queued state, NOT suppressed, NOT finalized, NOT unregistered.
    expect(suppressDelivery).not.toHaveBeenCalled();
    expect(enterQueuedFollowup).toHaveBeenCalledOnce();
    expect(markFullyComplete).not.toHaveBeenCalled();
    expect(markDispatchIdle).not.toHaveBeenCalled();
    expect(unregisterActiveDispatcherMock).not.toHaveBeenCalled();
    const registeredEntry = registerActiveDispatcherMock.mock.calls[0]?.[1];
    expect(registeredEntry?.isQueuedFollowup).toBe(true);

    // Core claims completion ownership for feishu so outbound sendText/background card is bypassed.
    expect(capturedReplyOptions.onQueuedFollowupReplyBatch.ownsCompletion('feishu')).toBe(true);
    expect(capturedReplyOptions.onQueuedFollowupReplyBatch.ownsCompletion('slack')).toBe(false);

    // Previous turn finishes and core starts this queued followup run.
    capturedReplyOptions.onPreparedAgentRunStart({ runId: 'run-followup-42' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(registeredEntry?.isQueuedFollowup).toBe(false);
    expect(activateQueuedFollowup).toHaveBeenCalledWith({
      runId: 'run-followup-42',
      sessionKey: 'agent:main:feishu:direct:ou_user_1',
    });

    // Intermediate progress payload routes as block without settling.
    await capturedReplyOptions.onQueuedFollowupReplyBatch({
      kind: 'queued-followup',
      runId: 'run-followup-42',
      originatingChannel: 'feishu',
      payloads: [{ text: '正在核查工单…' }],
      completion: { kind: 'progress' },
    });
    expect(deliverQueuedFollowupPayload).toHaveBeenCalledWith({ text: '正在核查工单…' }, { kind: 'block' });
    expect(markFullyComplete).not.toHaveBeenCalled();

    // Terminal completion delivers final answer through the same streaming card and unregisters.
    await capturedReplyOptions.onQueuedFollowupReplyBatch({
      kind: 'queued-followup',
      runId: 'run-followup-42',
      originatingChannel: 'feishu',
      payloads: [{ text: '是的，这个工单没有重新编译，仅做实例迁移重建。' }],
      completion: { kind: 'completed' },
    });
    expect(deliverQueuedFollowupPayload).toHaveBeenCalledWith(
      { text: '是的，这个工单没有重新编译，仅做实例迁移重建。' },
      { kind: 'final' },
    );
    expect(markFullyComplete).toHaveBeenCalledWith();
    expect(markDispatchIdle).toHaveBeenCalledOnce();
    expect(unregisterActiveDispatcherMock).toHaveBeenCalledWith('queue-key', registeredEntry);
    expect(dropQueuedFollowup).not.toHaveBeenCalled();
  });

  it('handles fast activation race, queue-cap drops, collect coalescing, failure, and recall cleanly for queued followup', async () => {
    // 1. Fast race: onPreparedAgentRunStart fires before dispatchReplyFromConfig resolves deferred=followup.
    const enterFast = vi.fn(async () => {});
    const activateFast = vi.fn(async () => {});
    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle: vi.fn(async () => {}),
      markFullyComplete: vi.fn(),
      abortCard: vi.fn(async () => {}),
      suppressDelivery: vi.fn(),
      bindPreparedRunId: vi.fn(),
      enterQueuedFollowup: enterFast,
      activateQueuedFollowup: activateFast,
      deliverQueuedFollowupPayload: vi.fn(async () => {}),
    });
    dispatchReplyFromConfigMock.mockImplementationOnce(async ({ replyOptions }: any) => {
      replyOptions.onPreparedAgentRunStart({ runId: 'run-fast-1' });
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 }, deferredToActiveRun: 'followup' };
    });
    const dcFast = makeContext('fast race');
    dcFast.core.channel.commands.isControlCommandMessage = vi.fn(() => false);
    buildDispatchContextMock.mockReturnValue(dcFast);
    await dispatchToAgent({
      ctx: dcFast.ctx as never,
      mediaPayload: {},
      account: dcFast.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });
    expect(enterFast).not.toHaveBeenCalled();
    expect(activateFast).toHaveBeenCalledWith({
      runId: 'run-fast-1',
      sessionKey: 'agent:main:feishu:direct:ou_user_1',
    });

    // 2. Queue-cap drop: finalizes placeholder card with drop notice and unregisters.
    const dropMock = vi.fn(async () => {});
    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle: vi.fn(async () => {}),
      markFullyComplete: vi.fn(),
      abortCard: vi.fn(async () => {}),
      suppressDelivery: vi.fn(),
      enterQueuedFollowup: vi.fn(async () => {}),
      activateQueuedFollowup: vi.fn(async () => {}),
      deliverQueuedFollowupPayload: vi.fn(async () => {}),
      dropQueuedFollowup: dropMock,
    });
    let dropOpts: any;
    dispatchReplyFromConfigMock.mockImplementationOnce(async ({ replyOptions }: any) => {
      dropOpts = replyOptions;
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 }, deferredToActiveRun: 'followup' };
    });
    await dispatchToAgent({
      ctx: dcFast.ctx as never,
      mediaPayload: {},
      account: dcFast.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });
    dropOpts.onFollowupQueueDisposition('queue-cap-old');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dropMock).toHaveBeenCalledWith(expect.stringContaining('排队消息已满'));

    // 3. Failure completion routes through failQueuedFollowup and unregisters.
    const failMock = vi.fn(async () => {});
    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle: vi.fn(async () => {}),
      markFullyComplete: vi.fn(),
      abortCard: vi.fn(async () => {}),
      suppressDelivery: vi.fn(),
      enterQueuedFollowup: vi.fn(async () => {}),
      activateQueuedFollowup: vi.fn(async () => {}),
      deliverQueuedFollowupPayload: vi.fn(async () => {}),
      failQueuedFollowup: failMock,
    });
    let failOpts: any;
    dispatchReplyFromConfigMock.mockImplementationOnce(async ({ replyOptions }: any) => {
      failOpts = replyOptions;
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 }, deferredToActiveRun: 'followup' };
    });
    await dispatchToAgent({
      ctx: dcFast.ctx as never,
      mediaPayload: {},
      account: dcFast.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });
    await failOpts.onQueuedFollowupReplyBatch({
      kind: 'queued-followup',
      runId: 'run-fail-1',
      originatingChannel: 'feishu',
      payloads: [],
      completion: { kind: 'failed', error: 'upstream 502' },
    });
    expect(failMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'upstream 502' }));
  });

  it('passes deliberateSilent=true to markFullyComplete when OpenClaw reports deliberateSilentTerminalReply', async () => {
    const markFullyComplete = vi.fn();
    const markDispatchIdle = vi.fn(async () => {});
    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle,
      markFullyComplete,
      abortCard: vi.fn(async () => {}),
      suppressDelivery: vi.fn(),
    });
    dispatchReplyFromConfigMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deliberateSilentTerminalReply: true,
    });

    const dc = makeContext('@李枞 应该是前端的 bug');
    dc.core.channel.commands.isControlCommandMessage = vi.fn(() => false);
    buildDispatchContextMock.mockReturnValue(dc);

    await dispatchToAgent({
      ctx: dc.ctx as never,
      mediaPayload: {},
      account: dc.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });

    expect(markFullyComplete).toHaveBeenCalledWith({ deliberateSilent: true });
    expect(markDispatchIdle).toHaveBeenCalledOnce();
  });

  it('does not mark deliberateSilent when deliberateSilentTerminalReply came from beforeAgentRunBlocked', async () => {
    const markFullyComplete = vi.fn();
    const markDispatchIdle = vi.fn(async () => {});
    createFeishuReplyDispatcherMock.mockReturnValueOnce({
      dispatcher: { waitForIdle: vi.fn(async () => {}) },
      replyOptions: {},
      markDispatchIdle,
      markFullyComplete,
      abortCard: vi.fn(async () => {}),
      suppressDelivery: vi.fn(),
    });
    dispatchReplyFromConfigMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deliberateSilentTerminalReply: true,
      beforeAgentRunBlocked: { reason: 'policy' },
    });

    const dc = makeContext('blocked turn');
    dc.core.channel.commands.isControlCommandMessage = vi.fn(() => false);
    buildDispatchContextMock.mockReturnValue(dc);

    await dispatchToAgent({
      ctx: dc.ctx as never,
      mediaPayload: {},
      account: dc.account as never,
      accountScopedCfg: {} as never,
      historyLimit: 0,
      commandAuthorized: true,
      inboundQueueLane: 'main',
    });

    expect(markFullyComplete).toHaveBeenCalledWith();
    expect(markDispatchIdle).toHaveBeenCalledOnce();
  });
});
