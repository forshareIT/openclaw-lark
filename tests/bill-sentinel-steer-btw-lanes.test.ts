import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractRawTextFromEvent,
  isBtwCommandText,
  isControlLaneCommandText,
  isExplicitSteerWithBody,
  parseExplicitSteerBody,
  resolveInboundQueueLane,
} from '../src/channel/abort-detect';
import {
  _resetChatQueueState,
  buildLaneQueueKey,
  buildQueueKey,
  hasActiveTask,
} from '../src/channel/chat-queue';
import type { MonitorContext } from '../src/channel/types';

const { handleFeishuMessageMock } = vi.hoisted(() => ({
  handleFeishuMessageMock: vi.fn(),
}));

vi.mock('../src/messaging/inbound/handler', () => ({
  handleFeishuMessage: handleFeishuMessageMock,
}));

vi.mock('../src/core/accounts', () => ({
  getLarkAccount: () => ({ accountId: 'bill-sentinel', config: {} }),
}));

vi.mock('../src/messaging/inbound/policy', () => ({
  resolveFeishuGroupConfig: () => undefined,
  resolveFeishuOrdinaryGroupTopicReply: async () => false,
  isKnownFeishuOrdinaryGroupTopicRoot: () => false,
  resolveFeishuTopicId: ({ rootId, threadId }: { rootId?: string; threadId?: string }) => threadId ?? rootId,
}));

import { handleMessageEvent } from '../src/channel/event-handlers';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCtx(): MonitorContext & { logs: string[]; errors: string[] } {
  const logs: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  return {
    cfg: {} as never,
    accountId: 'bill-sentinel',
    chatHistories: new Map(),
    messageDedup: {
      tryRecord: (id: string) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    } as never,
    lark: { botOpenId: 'ou_bot_self', account: { appId: 'cli_test' } } as never,
    log: (msg: string) => logs.push(msg),
    error: (msg: string) => errors.push(msg),
    logs,
    errors,
  } as MonitorContext & { logs: string[]; errors: string[] };
}

function makeTextEvent(params: {
  messageId: string;
  text: string;
  chatId?: string;
  threadId?: string;
  rootId?: string;
  chatType?: 'group' | 'p2p';
}) {
  return {
    app_id: 'cli_test',
    sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId ?? 'oc_topic_group',
      chat_type: params.chatType ?? 'group',
      thread_id: params.threadId,
      root_id: params.rootId,
      message_type: 'text',
      content: JSON.stringify({ text: params.text }),
      create_time: String(Date.now()),
    },
  };
}

describe('inbound command lane classification', () => {
  it('extracts text and post messages with leading bot mentions stripped', () => {
    expect(
      extractRawTextFromEvent(
        makeTextEvent({ messageId: 'om_1', text: '@_user_1 /btw 你现在用的模型是什么名字?' }) as never,
      ),
    ).toBe('/btw 你现在用的模型是什么名字?');

    expect(
      extractRawTextFromEvent({
        message: {
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              content: [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: ' /steer 改查 RDS' }]],
            },
          }),
        },
      } as never),
    ).toBe('/steer 改查 RDS');

    expect(
      extractRawTextFromEvent({
        message: {
          message_type: 'post',
          content: JSON.stringify({
            content_v2: [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: ' /btw 模型是什么' }]],
          }),
        },
      } as never),
    ).toBe('/btw 模型是什么');
  });

  it('classifies /btw, /side, /steer, /tell, control commands, and main messages', () => {
    expect(isBtwCommandText('/btw 你现在用的模型是什么名字?')).toBe(true);
    expect(isBtwCommandText('/btw: 简单问一下')).toBe(true);
    expect(isBtwCommandText('/side what model?')).toBe(true);
    expect(isBtwCommandText('/btw')).toBe(true);
    expect(isBtwCommandText('/btwfoo bar')).toBe(false);

    expect(parseExplicitSteerBody('/steer 改查 RDS')).toBe('改查 RDS');
    expect(parseExplicitSteerBody('/tell\n先看最新日志')).toBe('先看最新日志');
    expect(parseExplicitSteerBody('/steer')).toBe('');
    expect(isExplicitSteerWithBody('/steer 改查 RDS')).toBe(true);
    expect(isExplicitSteerWithBody('/steer   ')).toBe(false);

    expect(isControlLaneCommandText('/status')).toBe(true);
    expect(isControlLaneCommandText('/models')).toBe(true);
    expect(isControlLaneCommandText('/context')).toBe(true);
    expect(isControlLaneCommandText('/help')).toBe(true);
    expect(isControlLaneCommandText('/approve req-1 allow-once')).toBe(true);
    expect(isControlLaneCommandText('/queue steer')).toBe(true);
    expect(isControlLaneCommandText('/stop')).toBe(true);
    expect(isControlLaneCommandText('停止')).toBe(true);
    expect(isControlLaneCommandText('/new')).toBe(false);
    expect(isControlLaneCommandText('/reset')).toBe(false);
    expect(isControlLaneCommandText('帮我查下账单')).toBe(false);

    // Lane resolution with active vs idle main task
    expect(resolveInboundQueueLane({ rawText: '/btw 什么模型', hasActiveMainTask: true })).toBe('btw');
    expect(resolveInboundQueueLane({ rawText: '/btw 什么模型', hasActiveMainTask: false })).toBe('btw');
    expect(resolveInboundQueueLane({ rawText: '/steer 先查 RDS', hasActiveMainTask: true })).toBe('control');
    expect(resolveInboundQueueLane({ rawText: '/steer 先查 RDS', hasActiveMainTask: false })).toBe('main');
    expect(resolveInboundQueueLane({ rawText: '/tell 直接结论', hasActiveMainTask: true })).toBe('control');
    expect(resolveInboundQueueLane({ rawText: '/tell 直接结论', hasActiveMainTask: false })).toBe('main');
    expect(resolveInboundQueueLane({ rawText: '/steer', hasActiveMainTask: false })).toBe('control');
    expect(resolveInboundQueueLane({ rawText: '/status', hasActiveMainTask: true })).toBe('control');
    expect(resolveInboundQueueLane({ rawText: '/new', hasActiveMainTask: true })).toBe('main');
    expect(resolveInboundQueueLane({ rawText: '普通问题', hasActiveMainTask: true })).toBe('main');
  });

  it('builds distinct queue keys for main, control, and per-message btw lanes', () => {
    const base = buildQueueKey('bill-sentinel', 'oc_1', 'omt_1');
    expect(buildLaneQueueKey({ accountId: 'bill-sentinel', chatId: 'oc_1', threadId: 'omt_1', lane: 'main' })).toBe(
      base,
    );
    expect(buildLaneQueueKey({ accountId: 'bill-sentinel', chatId: 'oc_1', threadId: 'omt_1', lane: 'control' })).toBe(
      `${base}:control`,
    );
    expect(
      buildLaneQueueKey({
        accountId: 'bill-sentinel',
        chatId: 'oc_1',
        threadId: 'omt_1',
        lane: 'btw',
        messageId: 'om_btw_1',
      }),
    ).toBe(`${base}:btw:om_btw_1`);
  });
});

describe('handleMessageEvent concurrent /btw and /steer bypass', () => {
  beforeEach(() => {
    _resetChatQueueState();
    handleFeishuMessageMock.mockReset();
  });

  afterEach(() => {
    _resetChatQueueState();
  });

  it('dispatches /btw, /steer, and /status immediately while a main turn is blocked in the same thread', async () => {
    const mainStarted = deferred();
    const releaseMain = deferred();
    const btw1Done = deferred();
    const btw2Done = deferred();
    const steerDone = deferred();
    const statusDone = deferred();
    const queuedFollowupStarted = deferred();

    const executionOrder: Array<{ msgId: string; lane?: string }> = [];

    handleFeishuMessageMock.mockImplementation(async (params: { event: any; inboundQueueLane?: string }) => {
      const msgId = params.event.message.message_id as string;
      executionOrder.push({ msgId, lane: params.inboundQueueLane });
      if (msgId === 'om_main_1') {
        mainStarted.resolve();
        await releaseMain.promise;
        return;
      }
      if (msgId === 'om_btw_1') {
        btw1Done.resolve();
        return;
      }
      if (msgId === 'om_btw_2') {
        btw2Done.resolve();
        return;
      }
      if (msgId === 'om_steer_1') {
        steerDone.resolve();
        return;
      }
      if (msgId === 'om_status_1') {
        statusDone.resolve();
        return;
      }
      if (msgId === 'om_main_2') {
        queuedFollowupStarted.resolve();
      }
    });

    const ctx = makeCtx();
    const threadId = 'omt_186800dbc14f9928';

    // 1. Start long-running main turn
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_main_1', threadId, text: '@_user_1 看看告警' }),
    );
    await mainStarted.promise;
    expect(hasActiveTask(buildQueueKey('bill-sentinel', 'oc_topic_group', threadId))).toBe(true);

    // 2. Enqueue a normal follow-up message -> must queue behind main turn
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_main_2', threadId, text: '@_user_1 顺便查下另一个表' }),
    );

    // 3. Send two /btw questions, one /steer, and one /status while main turn is STILL running
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_btw_1', threadId, text: '@_user_1 /btw 你现在用的模型是什么名字?' }),
    );
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_btw_2', threadId, text: '@_user_1 /side 另一个旁路问题' }),
    );
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_steer_1', threadId, text: '@_user_1 /steer 先别查 Hive，直接看 RDS' }),
    );
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_status_1', threadId, text: '@_user_1 /status' }),
    );

    // All bypass commands MUST complete before main turn is released
    await Promise.all([btw1Done.promise, btw2Done.promise, steerDone.promise, statusDone.promise]);

    expect(executionOrder).toEqual([
      { msgId: 'om_main_1', lane: 'main' },
      { msgId: 'om_btw_1', lane: 'btw' },
      { msgId: 'om_btw_2', lane: 'btw' },
      { msgId: 'om_steer_1', lane: 'control' },
      { msgId: 'om_status_1', lane: 'control' },
    ]);

    // Normal follow-up was logged as queued and has NOT started yet
    expect(ctx.logs.some((line) => line.includes('om_main_2') && line.includes('— queued'))).toBe(true);
    expect(ctx.logs.some((line) => line.includes('om_btw_1') && line.includes('lane btw — immediate'))).toBe(true);
    expect(ctx.logs.some((line) => line.includes('om_steer_1') && line.includes('lane control — immediate'))).toBe(true);

    // 4. Release main turn -> normal follow-up now runs on main lane
    releaseMain.resolve();
    await queuedFollowupStarted.promise;
    expect(executionOrder.at(-1)).toEqual({ msgId: 'om_main_2', lane: 'main' });

    // Wait a tick for queue cleanup, then verify idle /steer uses main lane (immediate)
    await new Promise((r) => setTimeout(r, 10));
    const idleSteerDone = deferred();
    handleFeishuMessageMock.mockImplementationOnce(async (params: { event: any; inboundQueueLane?: string }) => {
      executionOrder.push({ msgId: params.event.message.message_id, lane: params.inboundQueueLane });
      idleSteerDone.resolve();
    });
    await handleMessageEvent(
      ctx,
      makeTextEvent({ messageId: 'om_steer_idle', threadId, text: '@_user_1 /steer 空闲时发的新指令' }),
    );
    await idleSteerDone.promise;
    expect(executionOrder.at(-1)).toEqual({ msgId: 'om_steer_idle', lane: 'main' });
    expect(ctx.logs.some((line) => line.includes('om_steer_idle') && line.includes('— immediate'))).toBe(true);
  });
});
