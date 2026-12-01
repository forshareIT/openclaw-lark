import { afterEach, describe, expect, it, vi } from 'vitest';
import { LarkClient } from '../src/core/lark-client';
import { parseMessageEvent } from '../src/messaging/inbound/parse';
import { mentionedBot } from '../src/messaging/inbound/mention';
import type { LarkAccount } from '../src/core/types';

vi.mock('../src/messaging/inbound/handler', () => ({
  handleFeishuMessage: vi.fn().mockResolvedValue(undefined),
}));

const mockEnqueueFeishuChatTask = vi.fn(async (params: { task: () => Promise<void> }) => {
  await params.task();
  return { status: 'immediate' as const };
});

vi.mock('../src/channel/chat-queue', () => ({
  buildQueueKey: (accountId: string, chatId: string, threadId?: string) =>
    threadId ? `${accountId}:${chatId}:thread:${threadId}` : `${accountId}:${chatId}`,
  enqueueFeishuChatTask: (params: unknown) => mockEnqueueFeishuChatTask(params as never),
  hasActiveTask: () => false,
  getActiveDispatcher: () => undefined,
  isRecalledMessageOrTopic: () => false,
  recordRecalledMessage: () => true,
  cancelActiveDispatchersForRecall: () => 0,
  threadScopedKey: (base: string, threadId?: string) => (threadId ? `${base}:thread:${threadId}` : base),
}));

import { handleMessageEvent } from '../src/channel/event-handlers';
import { handleFeishuMessage } from '../src/messaging/inbound/handler';
import type { MonitorContext } from '../src/channel/types';

function makeAccount(accountId = 'default'): LarkAccount {
  return {
    accountId,
    enabled: true,
    configured: true,
    appId: 'cli_prod_test',
    appSecret: 'secret_test',
    brand: 'feishu',
    config: {},
  } as unknown as LarkAccount;
}

function attachMockSdk(client: LarkClient, requestImpl: (req: { method: string; url: string }) => Promise<unknown>) {
  const request = vi.fn(requestImpl);
  (client as unknown as { _sdk: { request: typeof request } })._sdk = { request };
  return request;
}

describe('LarkClient botOpenId startup retry, bot/v3/info fallback, and lazy recovery', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await LarkClient.clearCache();
  });

  it('falls back to GET /open-apis/bot/v3/info when openclaw_bot/ping hits EPROTO TLS error', async () => {
    const client = LarkClient.fromAccount(makeAccount('fallback-eproto'));
    const request = attachMockSdk(client, async (req) => {
      if (req.url === '/open-apis/bot/v1/openclaw_bot/ping') {
        throw new Error('write EPROTO: SSL routines:tls_validate_record_header:wrong version number');
      }
      if (req.url === '/open-apis/bot/v3/info') {
        return {
          code: 0,
          msg: 'ok',
          bot: {
            open_id: 'ou_prod_bot_123',
            app_name: 'Bill Sentinel(Prod)',
          },
        };
      }
      throw new Error(`unexpected url ${req.url}`);
    });

    const result = await client.probe();
    expect(result).toEqual({
      ok: true,
      appId: 'cli_prod_test',
      botOpenId: 'ou_prod_bot_123',
      botName: 'Bill Sentinel(Prod)',
    });
    expect(client.botOpenId).toBe('ou_prod_bot_123');
    expect(client.botName).toBe('Bill Sentinel(Prod)');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toMatchObject({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    });
  });

  it('falls back to bot/v3/info when ping omits botID and never clobbers cached botOpenId on later failure', async () => {
    const client = LarkClient.fromAccount(makeAccount('fallback-empty-ping'));
    let phase: 'empty-ping' | 'total-fail' = 'empty-ping';

    attachMockSdk(client, async (req) => {
      if (phase === 'total-fail') {
        throw new Error('network down');
      }
      if (req.url === '/open-apis/bot/v1/openclaw_bot/ping') {
        return { code: 0, data: {} };
      }
      if (req.url === '/open-apis/bot/v3/info') {
        return {
          code: 0,
          data: {
            bot: {
              open_id: 'ou_prod_bot_456',
              app_name: 'Bill Sentinel(Prod)',
            },
          },
        };
      }
      throw new Error(`unexpected url ${req.url}`);
    });

    const first = await client.probe();
    expect(first.ok).toBe(true);
    expect(client.botOpenId).toBe('ou_prod_bot_456');

    phase = 'total-fail';
    const second = await client.probe();
    expect(second.ok).toBe(false);
    // Cached botOpenId must remain intact after a later probe failure.
    expect(client.botOpenId).toBe('ou_prod_bot_456');
  });

  it('retries startup probe inside startWS on transient failures and invokes onReady before waitForAbort', async () => {
    const client = LarkClient.fromAccount(makeAccount('startup-retry'));
    let pingAttempts = 0;

    attachMockSdk(client, async (req) => {
      if (req.url === '/open-apis/bot/v1/openclaw_bot/ping') {
        pingAttempts += 1;
        if (pingAttempts === 1) {
          throw new Error('write EPROTO wrong version number');
        }
        return {
          code: 0,
          data: {
            pingBotInfo: {
              botID: 'ou_recovered_on_attempt_2',
              botName: 'Bill Sentinel(Prod)',
            },
          },
        };
      }
      if (req.url === '/open-apis/bot/v3/info') {
        throw new Error('temporary gateway timeout');
      }
      throw new Error(`unexpected url ${req.url}`);
    });

    const events: string[] = [];
    vi.spyOn(client as unknown as { waitForAbort: () => Promise<void> }, 'waitForAbort').mockImplementation(async () => {
      events.push(`waitForAbort:${client.botOpenId}`);
    });

    await client.startWS({
      handlers: {},
      startupProbeRetryDelaysMs: [1, 1],
      onReady: () => {
        events.push(`onReady:${client.botOpenId}`);
      },
    });

    expect(pingAttempts).toBe(2);
    expect(client.botOpenId).toBe('ou_recovered_on_attempt_2');
    expect(events).toEqual([
      'onReady:ou_recovered_on_attempt_2',
      'waitForAbort:ou_recovered_on_attempt_2',
    ]);
  });

  it('coalesces concurrent ensureBotOpenId calls, honors failure cooldown, and self-heals when Feishu recovers', async () => {
    const client = LarkClient.fromAccount(makeAccount('ensure-coalesce'));
    let shouldFail = true;
    let resolvePendingPing: (() => void) | null = null;
    let pingCalls = 0;

    attachMockSdk(client, async (req) => {
      if (req.url === '/open-apis/bot/v1/openclaw_bot/ping') {
        pingCalls += 1;
        await new Promise<void>((resolve) => {
          resolvePendingPing = resolve;
        });
        if (shouldFail) {
          throw new Error('upstream outage');
        }
        return {
          code: 0,
          data: { pingBotInfo: { botID: 'ou_healed_bot', botName: 'Bill Sentinel(Prod)' } },
        };
      }
      throw new Error('bot/v3/info also unavailable');
    });

    // Launch two concurrent calls while first probe is in flight.
    const p1 = client.ensureBotOpenId({ cooldownMs: 5_000 });
    const p2 = client.ensureBotOpenId({ cooldownMs: 5_000 });
    expect(pingCalls).toBe(1);
    resolvePendingPing?.();
    expect(await Promise.all([p1, p2])).toEqual([undefined, undefined]);
    expect(pingCalls).toBe(1);

    // Within cooldown window, should short-circuit without calling Feishu again.
    expect(await client.ensureBotOpenId({ cooldownMs: 5_000 })).toBeUndefined();
    expect(pingCalls).toBe(1);

    // Once cooldown expires (or cooldownMs: 0) and Feishu recovers, self-heals immediately.
    shouldFail = false;
    const p3 = client.ensureBotOpenId({ cooldownMs: 0 });
    // Flush microtask so resolvePendingPing is assigned.
    await Promise.resolve();
    resolvePendingPing?.();
    expect(await p3).toBe('ou_healed_bot');
    expect(client.botOpenId).toBe('ou_healed_bot');
    expect(pingCalls).toBe(2);

    // Subsequent calls hit O(1) cache without touching network.
    expect(await client.ensureBotOpenId()).toBe('ou_healed_bot');
    expect(pingCalls).toBe(2);
  });

  it('lazily recovers botOpenId during handleMessageEvent so group @bot mentions are not silently rejected', async () => {
    (handleFeishuMessage as ReturnType<typeof vi.fn>).mockClear();
    const client = LarkClient.fromAccount(makeAccount('lazy-inbound-heal'));

    // Simulate startup failure leaving botOpenId undefined, followed by Feishu recovery.
    attachMockSdk(client, async (req) => {
      if (req.url === '/open-apis/bot/v1/openclaw_bot/ping') {
        return {
          code: 0,
          data: {
            pingBotInfo: {
              botID: 'ou_ecde491c4e0719e8bdce65e407801799',
              botName: 'Bill Sentinel(Prod)',
            },
          },
        };
      }
      throw new Error(`unexpected url ${req.url}`);
    });

    expect(client.botOpenId).toBeUndefined();

    const ctx: MonitorContext = {
      cfg: {} as never,
      accountId: 'lazy-inbound-heal',
      chatHistories: new Map(),
      messageDedup: {
        tryRecord: () => true,
      } as never,
      lark: client,
      log: () => {},
      error: () => {},
    } as unknown as MonitorContext;

    const groupEvent = {
      app_id: 'cli_prod_test',
      sender: {
        sender_id: { open_id: 'ou_human_yang' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_topic_mention_test',
        chat_id: 'oc_ad7d51b4d29645902dc838e5dafca96c',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 服务树节点维表怎么合并' }),
        create_time: String(Date.now()),
        mentions: [
          {
            key: '@_user_1',
            id: { open_id: 'ou_ecde491c4e0719e8bdce65e407801799' },
            name: 'Bill Sentinel(Prod)',
          },
        ],
      },
    };

    await handleMessageEvent(ctx, groupEvent);

    expect(handleFeishuMessage).toHaveBeenCalledOnce();
    const forwardedParams = (handleFeishuMessage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(forwardedParams.botOpenId).toBe('ou_ecde491c4e0719e8bdce65e407801799');

    // Verify downstream parseMessageEvent + mentionedBot recognizes the @mention.
    const parsed = await parseMessageEvent(groupEvent as never, forwardedParams.botOpenId);
    expect(mentionedBot(parsed)).toBe(true);
  });
});
