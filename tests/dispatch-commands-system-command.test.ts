import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dispatchReplyWithBufferedBlockDispatcherMock, sendMessageFeishuMock, addReactionFeishuMock } = vi.hoisted(
  () => ({
    dispatchReplyWithBufferedBlockDispatcherMock: vi.fn(),
    sendMessageFeishuMock: vi.fn().mockResolvedValue({}),
    addReactionFeishuMock: vi.fn().mockResolvedValue({ reactionId: 'react_1' }),
  }),
);

vi.mock('../src/core/lark-client', () => ({
  LarkClient: {
    runtime: {
      channel: {
        reply: {
          dispatchReplyWithBufferedBlockDispatcher: dispatchReplyWithBufferedBlockDispatcherMock,
        },
      },
    },
  },
}));

vi.mock('../src/core/lark-logger', () => ({
  larkLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../src/core/lark-ticket', () => ({
  ticketElapsed: () => 1,
}));

vi.mock('../src/card/reply-dispatcher', () => ({
  createFeishuReplyDispatcher: vi.fn(),
}));

vi.mock('../src/card/tool-use-trace-store', () => ({
  startToolUseTraceRun: vi.fn(),
}));

vi.mock('../src/messaging/outbound/send', () => ({
  sendMessageFeishu: sendMessageFeishuMock,
}));

vi.mock('../src/messaging/outbound/reactions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/messaging/outbound/reactions')>();
  return {
    ...actual,
    addReactionFeishu: addReactionFeishuMock,
  };
});

vi.mock('../src/messaging/inbound/dispatch-builders', () => ({
  buildInboundPayload: vi.fn(),
}));

import { dispatchSystemCommand } from '../src/messaging/inbound/dispatch-commands';
import {
  buildQueueKey,
  registerActiveDispatcher,
  unregisterActiveDispatcher,
} from '../src/channel/chat-queue';

function createDispatchContext(
  content: string,
  overrides?: { chatId?: string; messageId?: string; senderId?: string; threadId?: string; isThread?: boolean },
) {
  return {
    ctx: {
      chatId: overrides?.chatId ?? 'oc_chat_1',
      messageId: overrides?.messageId ?? 'om_msg_1',
      senderId: overrides?.senderId ?? 'ou_sender_1',
      threadId: overrides?.threadId,
      content,
    },
    accountScopedCfg: {} as never,
    account: { accountId: 'default' },
    log: vi.fn(),
    error: vi.fn(),
    core: {
      channel: {
        reply: {
          dispatchReplyWithBufferedBlockDispatcher: dispatchReplyWithBufferedBlockDispatcherMock,
        },
      },
    },
    isThread: overrides?.isThread ?? false,
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('dispatchSystemCommand', () => {
  it.each(['/new', '/reset', '/steer 改查 RDS', '/tell 直接结论'])(
    'suppresses tool detail deliveries for %s session/steer commands',
    async (command) => {
      dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(
        async (params: {
          dispatcherOptions: {
            deliver: (payload: { text?: string }, info: { kind: 'tool' | 'final' | 'block' }) => Promise<void>;
          };
          replyOptions: {
            shouldEmitToolResult?: () => boolean;
            shouldEmitToolOutput?: () => boolean;
          };
        }) => {
          expect(params.replyOptions.shouldEmitToolResult).toBeUndefined();
          expect(params.replyOptions.shouldEmitToolOutput).toBeUndefined();

          await params.dispatcherOptions.deliver({ text: '📖 Read startup.md' }, { kind: 'tool' });
          await params.dispatcherOptions.deliver({ text: 'New session started' }, { kind: 'final' });
        },
      );

      await dispatchSystemCommand(createDispatchContext(command), {} as never, 'om_reply_1');

      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
      expect(sendMessageFeishuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'New session started',
        }),
      );
    },
  );

  it('keeps tool detail deliveries for non-session system commands', async () => {
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(
      async (params: {
        dispatcherOptions: {
          deliver: (payload: { text?: string }, info: { kind: 'tool' | 'final' | 'block' }) => Promise<void>;
        };
        replyOptions: {
          shouldEmitToolResult?: () => boolean;
          shouldEmitToolOutput?: () => boolean;
        };
      }) => {
        expect(params.replyOptions.shouldEmitToolResult).toBeUndefined();
        expect(params.replyOptions.shouldEmitToolOutput).toBeUndefined();

        await params.dispatcherOptions.deliver({ text: '🔧 Help lookup' }, { kind: 'tool' });
        await params.dispatcherOptions.deliver({ text: 'Help text' }, { kind: 'final' });
      },
    );

    await dispatchSystemCommand(createDispatchContext('/help'), {} as never, 'om_reply_1');

    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(2);
    expect(sendMessageFeishuMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        text: '🔧 Help lookup',
      }),
    );
    expect(sendMessageFeishuMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        text: 'Help text',
      }),
    );
    expect(addReactionFeishuMock).not.toHaveBeenCalled();
  });

  it.each(['/steer 顺便查下昨天的数据', '/tell 直接给结论', '/steer@bill_bot 改查 RDS'])(
    'adds Feishu Get (了解) reaction without extra text reply when %s is injected into active run',
    async (command) => {
      dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        deferredToActiveRun: 'steer',
      });

      await dispatchSystemCommand(createDispatchContext(command), {} as never, undefined);

      expect(sendMessageFeishuMock).not.toHaveBeenCalled();
      expect(addReactionFeishuMock).toHaveBeenCalledTimes(1);
      expect(addReactionFeishuMock).toHaveBeenCalledWith({
        cfg: {},
        messageId: 'om_msg_1',
        emojiType: 'Get',
        accountId: 'default',
      });
    },
  );

  it('sanitizes synthetic messageId suffixes before adding Get reaction', async () => {
    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: 'steer',
    });

    await dispatchSystemCommand(
      createDispatchContext('/steer 补充条件', { messageId: 'om_msg_2:suffix' }),
      {} as never,
      undefined,
    );

    expect(addReactionFeishuMock).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'om_msg_2',
        emojiType: 'Get',
      }),
    );
  });

  it('does not add Get reaction when /steer delivers a reply (usage or idle fallback) or is not steered', async () => {
    // 1. Bare /steer returns usage text (delivered=true)
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(
      async (params: {
        dispatcherOptions: {
          deliver: (payload: { text?: string }, info: { kind: 'tool' | 'final' | 'block' }) => Promise<void>;
        };
      }) => {
        await params.dispatcherOptions.deliver({ text: 'Usage: /steer <message>' }, { kind: 'final' });
        return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
      },
    );
    await dispatchSystemCommand(createDispatchContext('/steer'), {} as never, undefined);

    // 2. Unauthorized /steer is silently dropped without deferredToActiveRun
    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    });
    await dispatchSystemCommand(createDispatchContext('/steer 越权指令'), {} as never, undefined);

    // 3. Non-steer system command with delivered=false
    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    });
    await dispatchSystemCommand(createDispatchContext('/status'), {} as never, undefined);

    expect(addReactionFeishuMock).not.toHaveBeenCalled();
  });

  it('skips Get reaction on comment or synthetic targets and swallows reaction API failures gracefully', async () => {
    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: 'steer',
    });
    await dispatchSystemCommand(
      createDispatchContext('/steer 评论区测试', { chatId: 'comment:doc_1:reply_1' }),
      {} as never,
      undefined,
    );
    expect(addReactionFeishuMock).not.toHaveBeenCalled();

    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: 'steer',
    });
    addReactionFeishuMock.mockRejectedValueOnce(new Error('network error'));

    await expect(
      dispatchSystemCommand(createDispatchContext('/steer 容错测试'), {} as never, undefined),
    ).resolves.toBeUndefined();
    expect(addReactionFeishuMock).toHaveBeenCalledTimes(1);
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
  });

  it('reacts on the /steer message itself even when replyToMessageId points to a topic root message', async () => {
    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: 'steer',
    });

    await dispatchSystemCommand(
      createDispatchContext('/steer 直接给结论', { messageId: 'om_steer_msg', threadId: 'omt_1', isThread: true }),
      {} as never,
      'om_topic_root',
    );

    expect(addReactionFeishuMock).toHaveBeenCalledWith({
      cfg: {},
      messageId: 'om_steer_msg',
      emojiType: 'Get',
      accountId: 'default',
    });
  });

  it('notifies the user clearly when cross-user /steer is deferred to followup', async () => {
    const key = buildQueueKey('default', 'oc_chat_cross', 'omt_cross');
    const activeEntry = {
      accountId: 'default',
      chatId: 'oc_chat_cross',
      threadId: 'omt_cross',
      requesterId: 'ou_other_user',
      abortCard: vi.fn(async () => {}),
    };
    registerActiveDispatcher(key, activeEntry);
    try {
      dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        deferredToActiveRun: 'followup',
      });

      await dispatchSystemCommand(
        createDispatchContext('/steer 今天天气怎么样?', {
          chatId: 'oc_chat_cross',
          messageId: 'om_steer_cross',
          senderId: 'ou_owner_user',
          threadId: 'omt_cross',
          isThread: true,
        }),
        {} as never,
        'om_steer_cross',
      );

      expect(addReactionFeishuMock).not.toHaveBeenCalled();
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
      expect(sendMessageFeishuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'oc_chat_cross',
          replyToMessageId: 'om_steer_cross',
          replyInThread: true,
          text: expect.stringContaining('其他成员发起'),
        }),
      );
    } finally {
      unregisterActiveDispatcher(key, activeEntry);
    }
  });

  it('notifies the user when same-user /steer is deferred to followup and skips on comment targets', async () => {
    const key = buildQueueKey('default', 'oc_chat_same', 'omt_same');
    const activeEntry = {
      accountId: 'default',
      chatId: 'oc_chat_same',
      threadId: 'omt_same',
      requesterId: 'ou_same_user',
      abortCard: vi.fn(async () => {}),
    };
    registerActiveDispatcher(key, activeEntry);
    try {
      dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        deferredToActiveRun: 'followup',
      });

      await dispatchSystemCommand(
        createDispatchContext('/steer 补查一下分区', {
          chatId: 'oc_chat_same',
          messageId: 'om_steer_same',
          senderId: 'ou_same_user',
          threadId: 'omt_same',
          isThread: true,
        }),
        {} as never,
        'om_steer_same',
      );

      expect(addReactionFeishuMock).not.toHaveBeenCalled();
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
      expect(sendMessageFeishuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('收尾阶段'),
        }),
      );
    } finally {
      unregisterActiveDispatcher(key, activeEntry);
    }

    sendMessageFeishuMock.mockClear();
    dispatchReplyWithBufferedBlockDispatcherMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: 'followup',
    });
    await dispatchSystemCommand(
      createDispatchContext('/steer 评论区测试', { chatId: 'comment:doc_1:reply_1' }),
      {} as never,
      undefined,
    );
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
  });
});
