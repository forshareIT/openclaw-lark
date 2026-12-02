import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetForTesting as resetTraceStore,
  finalizeToolUseTraceRun,
  getToolUseTraceSteps,
  recordToolUseStart,
  startToolUseTraceRun,
} from '../src/card/tool-use-trace-store';
import { parseFeishuSessionScope } from '../src/core/feishu-message-id';
import {
  _resetRestartCardRecoveryForTesting,
  peekOutboundSessionRouteHint,
  recordOutboundSessionRouteHint,
} from '../src/card/restart-card-recovery';
import {
  _resetBackgroundTaskCardForTesting,
  hasRunBackgroundContinuation,
  maybeDeliverBackgroundYieldAcknowledgment,
  noteRunStarted,
  observeBackgroundContinuationToolResult,
  observeBackgroundContinuationToolStart,
  recordSessionKeyIdentity,
} from '../src/card/background-task-card';
import {
  evaluateFeishuMessageSending,
  evaluateFeishuReplyPayloadSending,
  feishuOutbound,
} from '../src/messaging/outbound/outbound';
import { LarkClient } from '../src/core/lark-client';

function makeTempStore(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-yield-tracker-'));
  return path.join(dir, 'background-task-cards.json');
}

describe('P0 fix: finalizeToolUseTraceRun never throws ReferenceError on pending running steps', () => {
  afterEach(() => {
    resetTraceStore();
    vi.restoreAllMocks();
  });

  it('finalizes unmatched running steps cleanly with default or explicit error', () => {
    const tk1 = startToolUseTraceRun();
    recordToolUseStart({ traceKey: tk1, toolName: 'exec', toolCallId: 'call_1' });

    expect(() => finalizeToolUseTraceRun(tk1)).not.toThrow();
    const steps = getToolUseTraceSteps(tk1);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      toolName: 'exec',
      status: 'error',
      error: 'tool status not synchronized before completion',
    });
    expect(steps[0]!.finishedAt).toBeDefined();

    // Custom error option is respected on subsequent runs.
    const tk2 = startToolUseTraceRun();
    recordToolUseStart({ traceKey: tk2, toolName: 'exec', toolCallId: 'call_2' });
    expect(finalizeToolUseTraceRun(tk2, { error: 'custom sync failure' })).toBe(1);
    expect(getToolUseTraceSteps(tk2)[0]).toMatchObject({
      status: 'error',
      error: 'custom sync failure',
    });
  });

  it('marks pending sessions_yield as success on normal onIdle while marking other unmatched tools as error', () => {
    const tk = startToolUseTraceRun();
    recordToolUseStart({ traceKey: tk, toolName: 'dispatch_action', toolCallId: 'call_spawn' });
    recordToolUseStart({ traceKey: tk, toolName: 'sessions_yield', toolCallId: 'call_yield' });

    const finalized = finalizeToolUseTraceRun(tk, { markYieldAsSuccess: true });
    expect(finalized).toBe(2);
    const steps = getToolUseTraceSteps(tk);
    expect(steps[0]).toMatchObject({
      toolName: 'dispatch_action',
      status: 'error',
      error: 'tool status not synchronized before completion',
    });
    expect(steps[1]).toMatchObject({
      toolName: 'sessions_yield',
      status: 'success',
      error: undefined,
    });
  });
});

describe('parseFeishuSessionScope account-scoped DM & group keys', () => {
  it('parses account-scoped DM session keys used by multi-account OpenClaw 2026.11', () => {
    expect(
      parseFeishuSessionScope('agent:bill-sentinel:feishu:bill-sentinel:direct:ou_79981d5551c3d58bc64b8536c808cdfb'),
    ).toEqual({
      kind: 'direct',
      accountId: 'bill-sentinel',
      targetId: 'ou_79981d5551c3d58bc64b8536c808cdfb',
    });
  });

  it('parses account-scoped group thread keys and legacy keys without accountId', () => {
    expect(
      parseFeishuSessionScope('agent:bill-sentinel:feishu:bill-sentinel-dev:group:oc_abc:thread:om_root123'),
    ).toEqual({
      kind: 'group',
      accountId: 'bill-sentinel-dev',
      targetId: 'oc_abc',
      threadId: 'om_root123',
    });

    expect(parseFeishuSessionScope('agent:bill-sentinel:feishu:group:oc_abc:thread:om_root456')).toEqual({
      kind: 'group',
      targetId: 'oc_abc',
      threadId: 'om_root456',
    });

    expect(parseFeishuSessionScope('agent:bill-sentinel:feishu:direct:ou_legacy')).toEqual({
      kind: 'direct',
      targetId: 'ou_legacy',
    });
  });
});

describe('Mode A subagent_settle chain: message_sending hook + dispatch_action + sessions_yield live updates', () => {
  const tempStores: string[] = [];

  afterEach(() => {
    _resetBackgroundTaskCardForTesting(null);
    _resetRestartCardRecoveryForTesting();
    vi.restoreAllMocks();
    for (const p of tempStores.splice(0)) {
      try {
        fs.rmSync(path.dirname(p), { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it('unwraps dispatch_action(sessions_spawn) for background continuation tracking', () => {
    const sk = 'agent:bill-sentinel:feishu:bill-sentinel:direct:ou_79981d5551c3d58bc64b8536c808cdfb';
    noteRunStarted({ sessionKey: sk, runId: 'run-spawn-1', sessionId: 'e96c1019-3252-4db2-9fd3-85295711e2fc' });
    observeBackgroundContinuationToolStart(
      {
        toolName: 'dispatch_action',
        params: { id: 'sessions_spawn', args: { taskName: 'async-chain-2m-task-1' } },
        runId: 'run-spawn-1',
      },
      { sessionKey: sk, runId: 'run-spawn-1' },
    );
    expect(hasRunBackgroundContinuation({ sessionKey: sk, runId: 'run-spawn-1' })).toBe(true);

    // Also unwraps from result.tool.name if params.id is omitted.
    noteRunStarted({ sessionKey: sk, runId: 'run-spawn-2' });
    observeBackgroundContinuationToolResult(
      {
        toolName: 'dispatch_action',
        result: { tool: { id: 'openclaw:core:sessions_spawn', name: 'sessions_spawn' } },
        runId: 'run-spawn-2',
      },
      { sessionKey: sk, runId: 'run-spawn-2' },
    );
    expect(hasRunBackgroundContinuation({ sessionKey: sk, runId: 'run-spawn-2' })).toBe(true);
  });

  it('preserves runId/replyKind when message_sending runs after reply_payload_sending', () => {
    const sk = 'agent:bill-sentinel:feishu:bill-sentinel:direct:ou_79981d5551c3d58bc64b8536c808cdfb';
    recordSessionKeyIdentity(sk, 'e96c1019-3252-4db2-9fd3-85295711e2fc');

    evaluateFeishuReplyPayloadSending(
      { channel: 'feishu', sessionKey: sk, runId: 'run-rich-1', kind: 'final', payload: { text: 'hello' } },
      { channelId: 'feishu', accountId: 'bill-sentinel', conversationId: 'user:ou_79981d5551c3d58bc64b8536c808cdfb' },
    );
    evaluateFeishuMessageSending(
      { to: 'ou_79981d5551c3d58bc64b8536c808cdfb', content: 'hello', metadata: { channel: 'feishu', accountId: 'bill-sentinel' } },
      { channelId: 'feishu', accountId: 'bill-sentinel', conversationId: 'ou_79981d5551c3d58bc64b8536c808cdfb', sessionKey: sk },
    );

    const hint = peekOutboundSessionRouteHint({
      accountId: 'bill-sentinel',
      targetId: 'ou_79981d5551c3d58bc64b8536c808cdfb',
    });
    expect(hint).toMatchObject({
      accountId: 'bill-sentinel',
      targetId: 'ou_79981d5551c3d58bc64b8536c808cdfb',
      sessionKey: sk,
      runId: 'run-rich-1',
      replyKind: 'final',
      sessionId: 'e96c1019-3252-4db2-9fd3-85295711e2fc',
    });
  });

  it('streams stage 1 -> stage 2 via background sessions_yield ack and finalizes stage 3 via message_sending + sendText on the SAME CardKit card', async () => {
    const storePath = makeTempStore();
    tempStores.push(storePath);
    _resetBackgroundTaskCardForTesting(storePath, { idleFinalizeDelayMs: 60_000 });

    const createdCards: unknown[] = [];
    const updatedCards: Array<{ cardId: string; sequence: number; card: Record<string, unknown> }> = [];
    const sentMessages: Array<{ receiveId: string; msgType: string; content: string }> = [];

    const mockSdk = {
      cardkit: {
        v1: {
          card: {
            create: vi.fn(async ({ data }: { data: { data: string } }) => {
              createdCards.push(JSON.parse(data.data));
              return { code: 0, data: { card_id: 'card_bg_dm_chain_1' } };
            }),
            update: vi.fn(async ({ path: p, data }: { path: { card_id: string }; data: { sequence: number; card: { data: string } } }) => {
              updatedCards.push({
                cardId: p.card_id,
                sequence: data.sequence,
                card: JSON.parse(data.card.data),
              });
              return { code: 0, data: {} };
            }),
          },
        },
      },
      im: {
        message: {
          create: vi.fn(async ({ data }: { data: { receive_id: string; msg_type: string; content: string } }) => {
            sentMessages.push({
              receiveId: data.receive_id,
              msgType: data.msg_type,
              content: data.content,
            });
            return { code: 0, data: { message_id: 'om_tracker_msg_1', chat_id: 'oc_dm_1' } };
          }),
        },
      },
    };
    vi.spyOn(LarkClient, 'fromCfg').mockReturnValue({ sdk: mockSdk } as never);

    const cfg = {
      channels: {
        feishu: {
          accounts: {
            'bill-sentinel': { appId: 'cli_prod', appSecret: 'sec' },
          },
        },
      },
    } as never;
    const sk = 'agent:bill-sentinel:feishu:bill-sentinel:direct:ou_79981d5551c3d58bc64b8536c808cdfb';
    const sessionId = 'e96c1019-3252-4db2-9fd3-85295711e2fc';
    recordSessionKeyIdentity(sk, sessionId);

    // 0. Live user turn with active streaming controller must NOT emit duplicate background tracker card.
    const skippedLive = await maybeDeliverBackgroundYieldAcknowledgment({
      event: {
        toolName: 'sessions_yield',
        params: { acknowledgment: '好的，已启动串行异步任务链' },
      },
      ctx: { sessionKey: sk, sessionId, runId: 'live-turn-1' },
      cfg,
      hasActiveController: true,
    });
    expect(skippedLive).toBeUndefined();
    expect(createdCards).toHaveLength(0);

    // 1. Subagent settle wake #1: spawns Task 2/3 and yields with Stage 1 acknowledgment.
    noteRunStarted({ sessionKey: sk, runId: 'announce:requester-settle:task-1:yield-1', sessionId });
    observeBackgroundContinuationToolStart(
      { toolName: 'dispatch_action', params: { id: 'sessions_spawn' }, runId: 'announce:requester-settle:task-1:yield-1' },
      { sessionKey: sk, runId: 'announce:requester-settle:task-1:yield-1', sessionId },
    );
    observeBackgroundContinuationToolStart(
      { toolName: 'sessions_yield', runId: 'announce:requester-settle:task-1:yield-1' },
      { sessionKey: sk, runId: 'announce:requester-settle:task-1:yield-1', sessionId },
    );
    const stage1Res = await maybeDeliverBackgroundYieldAcknowledgment({
      event: {
        toolName: 'sessions_yield',
        params: { acknowledgment: '**异步任务 1/3 已完成**，已自动接续创建 **异步任务 2/3**。' },
        runId: 'announce:requester-settle:task-1:yield-1',
      },
      ctx: { sessionKey: sk, sessionId, runId: 'announce:requester-settle:task-1:yield-1' },
      cfg,
      hasActiveController: false,
    });
    expect(stage1Res?.messageId).toBe('om_tracker_msg_1');
    expect(createdCards).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.msgType).toBe('interactive');
    expect(JSON.stringify(createdCards[0])).toContain('后台任务追踪 · 进行中');
    expect(JSON.stringify(createdCards[0])).toContain('异步任务 1/3 已完成');
    expect(JSON.stringify(createdCards[0])).toContain(sessionId);

    // 2. Subagent settle wake #2: spawns Task 3/3 and yields with Stage 2 acknowledgment -> updates SAME card in place!
    noteRunStarted({ sessionKey: sk, runId: 'announce:requester-settle:task-2:yield-1', sessionId });
    observeBackgroundContinuationToolStart(
      { toolName: 'sessions_yield', runId: 'announce:requester-settle:task-2:yield-1' },
      { sessionKey: sk, runId: 'announce:requester-settle:task-2:yield-1', sessionId },
    );
    const stage2Res = await maybeDeliverBackgroundYieldAcknowledgment({
      event: {
        toolName: 'sessions_yield',
        result: JSON.stringify({
          status: 'yielded',
          acknowledgment: '**异步任务 2/3 已完成**，已自动接续创建 **异步任务 3/3**。',
        }),
        runId: 'announce:requester-settle:task-2:yield-1',
      },
      ctx: { sessionKey: sk, sessionId, runId: 'announce:requester-settle:task-2:yield-1' },
      cfg,
      hasActiveController: false,
    });
    expect(stage2Res?.messageId).toBe('om_tracker_msg_1');
    expect(createdCards).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
    expect(updatedCards).toHaveLength(1);
    expect(updatedCards[0]!.sequence).toBe(2);
    expect(JSON.stringify(updatedCards[0]!.card)).toContain('第 2 阶段');
    expect(JSON.stringify(updatedCards[0]!.card)).toContain('历史阶段记录（1 步）');
    expect(JSON.stringify(updatedCards[0]!.card)).toContain('异步任务 2/3 已完成');

    // 3. Subagent settle wake #3 (final): deliverOutboundPayloads triggers message_sending (NOT reply_payload_sending) -> sendText.
    noteRunStarted({ sessionKey: sk, runId: 'announce:requester-settle:task-3:yield-1', sessionId });
    const finalSummary = '**全部 3 个串行异步任务（每轮 2 分钟）均已执行完成。**';
    const decision = evaluateFeishuMessageSending(
      {
        to: 'ou_79981d5551c3d58bc64b8536c808cdfb',
        content: finalSummary,
        metadata: { channel: 'feishu', accountId: 'bill-sentinel' },
      },
      {
        channelId: 'feishu',
        accountId: 'bill-sentinel',
        conversationId: 'ou_79981d5551c3d58bc64b8536c808cdfb',
        sessionKey: sk,
      },
    );
    expect(decision).toBeUndefined();

    const finalRes = await feishuOutbound.sendText!({
      cfg,
      to: 'ou_79981d5551c3d58bc64b8536c808cdfb',
      text: finalSummary,
      accountId: 'bill-sentinel',
    } as never);

    // Must update the SAME CardKit tracker card to completed — NOT send a plain-text post!
    expect(finalRes.messageId).toBe('om_tracker_msg_1');
    expect(sentMessages).toHaveLength(1); // still only 1 Feishu IM message created!
    expect(updatedCards).toHaveLength(2);
    expect(updatedCards[1]!.cardId).toBe('card_bg_dm_chain_1');
    expect(updatedCards[1]!.sequence).toBe(3);
    const finalCardJson = JSON.stringify(updatedCards[1]!.card);
    expect(finalCardJson).toContain('后台任务追踪 · 已完成');
    expect(finalCardJson).toContain('共 3 阶段');
    expect(finalCardJson).toContain('历史阶段记录（2 步）');
    expect(finalCardJson).toContain('全部 3 个串行异步任务');
    expect(finalCardJson).toContain(sessionId);
    expect((updatedCards[1]!.card.header as { template?: string })?.template).toBe('green');
  });

  it('recordOutboundSessionRouteHint does not leak fields across different sessionKeys', () => {
    recordOutboundSessionRouteHint({
      accountId: 'bill-sentinel',
      targetId: 'ou_a',
      sessionKey: 'agent:bill-sentinel:feishu:bill-sentinel:direct:ou_a',
      runId: 'run-old',
      replyKind: 'final',
    });
    recordOutboundSessionRouteHint({
      accountId: 'bill-sentinel',
      targetId: 'ou_a',
      sessionKey: 'agent:bill-sentinel:feishu:bill-sentinel:direct:ou_b',
    });
    const hint = peekOutboundSessionRouteHint({ accountId: 'bill-sentinel', targetId: 'ou_a' });
    expect(hint?.sessionKey).toBe('agent:bill-sentinel:feishu:bill-sentinel:direct:ou_b');
    expect(hint?.runId).toBeUndefined();
    expect(hint?.replyKind).toBeUndefined();
  });
});
