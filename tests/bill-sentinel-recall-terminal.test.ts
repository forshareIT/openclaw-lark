import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetChatQueueState,
  cancelActiveDispatchersForRecall,
  isRecalledMessageOrTopic,
  recordRecalledMessage,
  registerActiveDispatcher,
} from '../src/channel/chat-queue';
import {
  _bindControllerRunForTesting,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
  _unregisterActiveControllerForTesting,
  routeAgentEndToActiveController,
} from '../src/card/streaming-card-controller';

describe('Bill Sentinel recall cancellation', () => {
  beforeEach(() => {
    _resetChatQueueState();
    _resetActiveControllerRegistryForTesting();
  });

  it('suppresses and aborts a matching active dispatcher without invoking the abort-card path', () => {
    const suppressDelivery = vi.fn();
    const abortCard = vi.fn(async () => {});
    const abortController = new AbortController();
    const key = 'dev:oc_group:thread:omt_topic';

    expect(
      registerActiveDispatcher(key, {
        accountId: 'dev',
        chatId: 'oc_group',
        sourceMessageId: 'om_child',
        rootMessageId: 'om_root',
        threadId: 'omt_topic',
        suppressDelivery,
        abortCard,
        abortController,
      }),
    ).toBe(true);

    expect(recordRecalledMessage({ accountId: 'dev', chatId: 'oc_group', messageId: 'om_root' })).toBe(true);
    expect(cancelActiveDispatchersForRecall({ accountId: 'dev', chatId: 'oc_group', messageId: 'om_root' })).toBe(1);
    expect(suppressDelivery).toHaveBeenCalledWith('source_message_recalled');
    expect(abortController.signal.aborted).toBe(true);
    expect(abortCard).not.toHaveBeenCalled();
    expect(
      isRecalledMessageOrTopic({
        accountId: 'dev',
        chatId: 'oc_group',
        sourceMessageId: 'om_child',
        rootMessageId: 'om_root',
        threadId: 'omt_topic',
      }),
    ).toBe(true);
  });

  it('rejects a dispatcher that registers after its source message was recalled', () => {
    recordRecalledMessage({ accountId: 'dev', chatId: 'oc_group', messageId: 'om_child' });
    const suppressDelivery = vi.fn();
    const abortController = new AbortController();

    expect(
      registerActiveDispatcher('late', {
        accountId: 'dev',
        chatId: 'oc_group',
        sourceMessageId: 'om_child',
        suppressDelivery,
        abortCard: vi.fn(async () => {}),
        abortController,
      }),
    ).toBe(false);
    expect(suppressDelivery).toHaveBeenCalledOnce();
    expect(abortController.signal.aborted).toBe(true);
  });
});

describe('Bill Sentinel terminal failure correlation', () => {
  it('routes one sanitized agent_end failure to the exact run owner', async () => {
    const controller = {
      deps: { sessionKey: 'Session-A' },
      sessionAliases: new Set<string>(),
      toolCallIds: new Set<string>(),
      agentRunId: null as string | null,
      enqueueAgentEvent: vi.fn(async () => {}),
    };
    _registerActiveControllerForTesting(controller);
    expect(_bindControllerRunForTesting(controller, 'run-1', 'Session-A')).toBe(true);

    expect(
      await routeAgentEndToActiveController({
        runId: 'run-1',
        sessionKey: 'Session-A',
        error:
          'Bearer super-secret https://internal.example/path?a=1&token=secret /data00/home/zhubaoguang/private/file',
      }),
    ).toBe(true);

    expect(controller.enqueueAgentEvent).toHaveBeenCalledOnce();
    const calls = controller.enqueueAgentEvent.mock.calls as unknown as Array<[Record<string, any>]>;
    const event = calls[0]?.[0];
    expect(event?.stream).toBe('error');
    expect(event?.data?.status).toBe('failed');
    expect(event?.data?.error).toContain('Bearer [redacted]');
    expect(event?.data?.error).toContain('[internal endpoint]');
    expect(event?.data?.error).not.toContain('super-secret');
    expect(event?.data?.error).not.toContain('/data00/home/zhubaoguang');

    _unregisterActiveControllerForTesting(controller);
  });
});
