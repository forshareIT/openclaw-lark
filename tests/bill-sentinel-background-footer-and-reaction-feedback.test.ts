import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkClient } from '../src/core/lark-client';
import {
  _resetBackgroundTaskCardForTesting,
  noteRunStarted,
  observeBackgroundContinuationToolStart,
  observeBackgroundRunLlmMetrics,
  recordSessionKeyIdentity,
  scheduleBackgroundTaskCardIdleFinalize,
} from '../src/card/background-task-card';
import { _resetRestartCardRecoveryForTesting } from '../src/card/restart-card-recovery';
import { _resetActiveControllerRegistryForTesting } from '../src/card/streaming-card-controller';
import { handleReactionEvent } from '../src/channel/event-handlers';
import type { MonitorContext } from '../src/channel/types';
import { handleFeedbackCardAction, handleFeedbackReaction } from '../src/feedback/handler';
import { closeFeedbackStores, FeedbackStore } from '../src/feedback/store';
import { _resetThreadRootCacheForTesting } from '../src/messaging/outbound/deliver';
import { evaluateFeishuReplyPayloadSending, feishuOutbound } from '../src/messaging/outbound/outbound';
import * as reactionHandlerModule from '../src/messaging/inbound/reaction-handler';
import * as messageLookupModule from '../src/messaging/shared/message-lookup';

function makeProductionLikeCfg(databasePath: string, overrides: Record<string, unknown> = {}) {
  const { feedback: feedbackOverride, footer: footerOverride, ...rest } = overrides as Record<string, any>;
  return {
    channels: {
      feishu: {
        appId: 'cli_bill_sentinel',
        appSecret: 'secret',
        reactionNotifications: 'own',
        footer: {
          status: true,
          elapsed: true,
          tokens: true,
          cache: true,
          context: true,
          model: true,
          sessionId: true,
          ...(footerOverride ?? {}),
        },
        feedback: {
          enabled: true,
          contentMode: 'preview',
          databasePath,
          nativeReactions: true,
          identity: { display: 'positive-only', maxVisibleNames: 2, retentionDays: 30 },
          card: { refresh: false },
          dashboard: { enabled: false },
          ...(feedbackOverride ?? {}),
        },
        accounts: {
          'bill-sentinel': {
            enabled: true,
            appId: 'cli_bill_sentinel',
            appSecret: 'secret',
          },
        },
        ...rest,
      },
    },
  } as any;
}

function makeMonitorCtx(cfg: any, accountId = 'bill-sentinel'): MonitorContext {
  const seen = new Set<string>();
  return {
    cfg,
    accountId,
    chatHistories: new Map(),
    messageDedup: {
      tryRecord: (key: string) => {
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
    } as any,
    lark: { botOpenId: 'ou_bot_self', account: { appId: 'cli_bill_sentinel' } } as any,
    log: () => {},
    error: () => {},
  } as MonitorContext;
}

describe('Background task terminal card unified footer & feedback + reaction suppression', () => {
  let tmpDir: string;
  let trackerStoreFile: string;
  let feedbackDbPath: string;
  let origRuntime: unknown = undefined;
  try {
    origRuntime = LarkClient.runtime;
  } catch {
    origRuntime = undefined;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-bg-footer-fb-'));
    trackerStoreFile = path.join(tmpDir, 'background-task-cards.json');
    feedbackDbPath = path.join(tmpDir, 'feedback.sqlite');
    closeFeedbackStores();
    _resetActiveControllerRegistryForTesting();
    _resetRestartCardRecoveryForTesting(null);
    _resetBackgroundTaskCardForTesting(trackerStoreFile, { idleFinalizeDelayMs: 30 });
    _resetThreadRootCacheForTesting();
    LarkClient.setRuntime(undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeFeedbackStores();
    _resetBackgroundTaskCardForTesting(null);
    LarkClient.setRuntime(origRuntime as any);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('renders unified runtime footer + feedback buttons on single-stage cron/background terminal card and persists turn for card & reaction feedback', async () => {
    const sk = 'agent:bill-sentinel:feishu:group:oc_group_cron:topic:omt_topic_cron';
    const sessionId = 'fba21a90-9d07-44f6-a079-8d8a29ae588d';
    const runId = 'run-cron-day1';
    const cfg = makeProductionLikeCfg(feedbackDbPath, {
      feedback: {
        portal: {
          enabled: true,
          publicUrl: 'https://example.test/plugins/openclaw-lark/feedback-portal',
          brand: 'feishu',
        },
      },
    });

    // Mock OpenClaw session store returning fresh context fullness matching Pi multi-call run
    LarkClient.setRuntime({
      agent: {
        session: {
          resolveStorePath: () => '/tmp/fake-store.json',
          loadSessionStore: () => ({
            [sk.toLowerCase()]: {
              sessionId,
              model: 'google/gemini-4-neon',
              inputTokens: 45200,
              outputTokens: 1800,
              cacheRead: 120000,
              cacheWrite: 0,
              totalTokens: 327000,
              totalTokensFresh: true,
              contextTokens: 1048576,
            },
          }),
        },
      },
    } as any);

    const createdCards: any[] = [];
    vi.spyOn(LarkClient, 'fromCfg').mockReturnValue({
      sdk: {
        cardkit: {
          v1: {
            card: {
              create: vi.fn(async (req: any) => {
                createdCards.push(JSON.parse(req.data.data));
                return { code: 0, msg: 'success', data: { card_id: 'card_cron_1' } };
              }),
            },
          },
        },
        im: {
          message: {
            reply: vi.fn(async () => ({
              data: { message_id: 'om_cron_card_1', chat_id: 'oc_group_cron' },
            })),
          },
          v1: {
            message: {
              list: vi.fn(async () => ({ data: { items: [{ message_id: 'om_topic_root_cron' }] } })),
            },
          },
        },
      },
    } as any);

    const startedAt = Date.now() - 118_000;
    noteRunStarted({ sessionKey: sk, runId, sessionId, agentId: 'bill-sentinel', startedAt });
    observeBackgroundRunLlmMetrics(
      'input',
      { runId, sessionId, provider: 'ark', model: 'google/gemini-4-neon' },
      { sessionKey: sk, agentId: 'bill-sentinel', runId, sessionId },
    );
    observeBackgroundRunLlmMetrics(
      'output',
      {
        runId,
        sessionId,
        provider: 'ark',
        model: 'google/gemini-4-neon',
        usage: { input: 45200, output: 1800, cacheRead: 310000, cacheWrite: 0 },
      },
      { sessionKey: sk, agentId: 'bill-sentinel', runId, sessionId },
    );

    const bodyText = '定时观察 Day1 完成：任务 118410552 耗时 31m 16s，较基线下降 28%。';
    evaluateFeishuReplyPayloadSending(
      { kind: 'final', channel: 'feishu', sessionKey: sk, runId, payload: { text: bodyText } },
      { channelId: 'feishu', accountId: 'bill-sentinel', conversationId: 'chat:oc_group_cron', sessionKey: sk },
    );

    const sent = await feishuOutbound.sendText!({
      cfg,
      to: 'chat:oc_group_cron',
      text: bodyText,
      accountId: 'bill-sentinel',
      threadId: 'omt_topic_cron',
    });

    expect(sent.messageId).toBe('om_cron_card_1');
    expect(createdCards).toHaveLength(1);
    const card = createdCards[0];
    expect(card.header.template).toBe('green');
    expect(card.header.title.i18n_content.zh_cn).toBe('后台任务追踪 · 已完成');
    expect(card.config.enable_forward_interaction).toBe(true);

    const footerEl = card.body.elements.find(
      (el: any) => el.tag === 'markdown' && el.text_size === 'notation' && el.i18n_content?.zh_cn?.includes('会话 ID：'),
    );
    expect(footerEl).toBeDefined();
    const zhLines = footerEl.i18n_content.zh_cn.split('\n');
    expect(zhLines).toHaveLength(3);
    expect(zhLines[0]).toMatch(/^后台任务已完成 · 耗时 1m 5\ds · ark\/google\/gemini-4-neon$/);
    expect(zhLines[1]).toBe('↑ 45.2k ↓ 1.8k · 缓存读取 310k (87%) · 上下文 327k/1.0m (31%)');
    expect(zhLines[2]).toBe(`会话 ID：${sessionId}`);
    expect(zhLines[2]).not.toContain('`');

    // Feedback elements are embedded with refreshable CardKit IDs
    const elementIds = card.body.elements.map((el: any) => el.element_id).filter(Boolean);
    expect(elementIds).toEqual(expect.arrayContaining(['ocl_fb_header', 'ocl_fb_controls', 'ocl_fb_portal']));

    // Verify feedback turn persisted and bound to om_cron_card_1
    const store = new FeedbackStore({ databasePath: feedbackDbPath });
    const turn = store.findTurnByMessage({ accountId: 'bill-sentinel', messageId: 'om_cron_card_1' });
    expect(turn).toBeTruthy();
    expect(turn.chat_id).toBe('oc_group_cron');
    expect(turn.session_id).toBe(sessionId);
    expect(turn.status).toBe('completed');
    store.close();

    // Native THUMBSUP reaction on the cron card is captured by feedback and NEVER triggers AI!
    const resolveReactionSpy = vi.spyOn(reactionHandlerModule, 'resolveReactionContext');
    const handleReactionSpy = vi.spyOn(reactionHandlerModule, 'handleFeishuReaction');
    const ctx = makeMonitorCtx(cfg, 'bill-sentinel');

    await handleReactionEvent(
      ctx,
      {
        app_id: 'cli_bill_sentinel',
        event_id: 'evt_thumb_cron_1',
        message_id: 'om_cron_card_1',
        user_id: { open_id: 'ou_colleague_1' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        action_time: String(Date.now()),
      },
      'created',
    );

    expect(resolveReactionSpy).not.toHaveBeenCalled();
    expect(handleReactionSpy).not.toHaveBeenCalled();

    const verifyStore = new FeedbackStore({ databasePath: feedbackDbPath });
    const aggAfterLike = verifyStore.queryTurnFeedbackAggregate({
      turnId: turn.turn_id,
      accountId: 'bill-sentinel',
      chatId: 'oc_group_cron',
      answerMessageId: 'om_cron_card_1',
    });
    expect(aggAfterLike.helpful.count).toBe(1);
    expect(aggAfterLike.participantCount).toBe(1);

    // Removing THUMBSUP clears reaction feedback without triggering AI
    await handleReactionEvent(
      ctx,
      {
        app_id: 'cli_bill_sentinel',
        event_id: 'evt_thumb_cron_2',
        message_id: 'om_cron_card_1',
        user_id: { open_id: 'ou_colleague_1' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        action_time: String(Date.now() + 1000),
      },
      'deleted',
    );
    const aggAfterUnlike = verifyStore.queryTurnFeedbackAggregate({
      turnId: turn.turn_id,
      accountId: 'bill-sentinel',
      chatId: 'oc_group_cron',
      answerMessageId: 'om_cron_card_1',
    });
    expect(aggAfterUnlike.helpful.count).toBe(0);
    verifyStore.close();

    // Card button click on the same cron card also works cleanly
    const cardActionRes = handleFeedbackCardAction(
      {
        event_id: 'evt_card_click_1',
        open_message_id: 'om_cron_card_1',
        open_chat_id: 'oc_group_cron',
        operator: { open_id: 'ou_colleague_2', name: 'Tester' },
        action: {
          value: { action: 'openclaw_feedback', turn_id: turn.turn_id, signal: 'resolved' },
        },
        action_time: String(Date.now() + 2000),
      },
      makeProductionLikeCfg(feedbackDbPath),
      'bill-sentinel',
    );
    expect(cardActionRes?.toast?.type).toBe('success');
    expect(cardActionRes?.toast?.content).toContain('已解决');
  });

  it('keeps running stages lightweight without feedback buttons, then adds unified footer + feedback on in-place completion and idle-finalize (including DM chat_id mapping)', async () => {
    const sk = 'agent:bill-sentinel:feishu:direct:ou_dm_user_9';
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const cfg = makeProductionLikeCfg(feedbackDbPath);
    recordSessionKeyIdentity(sk, sessionId);

    const createdCards: any[] = [];
    const updatedCards: Array<{ seq: number; card: any }> = [];
    let msgCreateSeq = 0;
    vi.spyOn(LarkClient, 'fromCfg').mockReturnValue({
      sdk: {
        cardkit: {
          v1: {
            card: {
              create: vi.fn(async (req: any) => {
                createdCards.push(JSON.parse(req.data.data));
                return { code: 0, msg: 'success', data: { card_id: `card_dm_chain_${createdCards.length}` } };
              }),
              update: vi.fn(async (req: any) => {
                updatedCards.push({ seq: req.data.sequence, card: JSON.parse(req.data.card.data) });
                return { code: 0, msg: 'success' };
              }),
            },
          },
        },
        im: {
          message: {
            create: vi.fn(async () => {
              msgCreateSeq += 1;
              return {
                data:
                  msgCreateSeq === 1
                    ? { message_id: 'om_dm_tracker_1', chat_id: 'oc_dm_real_9' }
                    : { message_id: 'om_idle_tracker_2', chat_id: 'oc_idle_fb' },
              };
            }),
          },
        },
      },
    } as any);

    // Stage 1: running (yielded) -> NO feedback controls
    noteRunStarted({ sessionKey: sk, runId: 'run-dm-1', sessionId, agentId: 'bill-sentinel' });
    observeBackgroundContinuationToolStart(
      { toolName: 'sessions_yield', params: {}, runId: 'run-dm-1' },
      { sessionKey: sk, runId: 'run-dm-1', sessionId },
    );
    evaluateFeishuReplyPayloadSending(
      { kind: 'final', channel: 'feishu', sessionKey: sk, runId: 'run-dm-1', payload: { text: '阶段 1 正在跑数…' } },
      { channelId: 'feishu', accountId: 'bill-sentinel', conversationId: 'user:ou_dm_user_9', sessionKey: sk },
    );
    await feishuOutbound.sendText!({
      cfg,
      to: 'user:ou_dm_user_9',
      text: '阶段 1 正在跑数…',
      accountId: 'bill-sentinel',
    });

    expect(createdCards).toHaveLength(1);
    expect(createdCards[0].header.template).toBe('blue');
    expect(JSON.stringify(createdCards[0])).not.toContain('ocl_fb_header');
    expect(JSON.stringify(createdCards[0])).toContain('后台任务进行中');

    // Stage 2: terminal completion -> unified footer with 共 2 阶段 + feedback persisted under real oc_dm_real_9
    const run2Start = Date.now() - 12_000;
    noteRunStarted({ sessionKey: sk, runId: 'run-dm-2', sessionId, agentId: 'bill-sentinel', startedAt: run2Start });
    observeBackgroundRunLlmMetrics(
      'output',
      {
        runId: 'run-dm-2',
        sessionId,
        provider: 'ark',
        model: 'google/gemini-4-neon',
        usage: { input: 3200, output: 450, cacheRead: 10000, cacheWrite: 0 },
      },
      { sessionKey: sk, agentId: 'bill-sentinel', runId: 'run-dm-2', sessionId },
    );
    evaluateFeishuReplyPayloadSending(
      { kind: 'final', channel: 'feishu', sessionKey: sk, runId: 'run-dm-2', payload: { text: '阶段 2 全部完成！' } },
      { channelId: 'feishu', accountId: 'bill-sentinel', conversationId: 'user:ou_dm_user_9', sessionKey: sk },
    );
    await feishuOutbound.sendText!({
      cfg,
      to: 'user:ou_dm_user_9',
      text: '阶段 2 全部完成！',
      accountId: 'bill-sentinel',
    });

    expect(updatedCards).toHaveLength(1);
    expect(updatedCards[0].seq).toBe(2);
    expect(updatedCards[0].card.header.template).toBe('green');
    const finalJson = JSON.stringify(updatedCards[0].card);
    expect(finalJson).toContain('后台任务已完成 · 共 2 阶段');
    expect(finalJson).toContain('ark/google/gemini-4-neon');
    expect(finalJson).toContain('↑ 3.2k ↓ 450');
    expect(finalJson).toContain('ocl_fb_header');
    expect(finalJson).toContain('ocl_fb_controls');

    const store = new FeedbackStore({ databasePath: feedbackDbPath });
    const turn = store.findTurnByMessage({ accountId: 'bill-sentinel', messageId: 'om_dm_tracker_1' });
    expect(turn).toBeTruthy();
    expect(turn.chat_id).toBe('oc_dm_real_9');
    store.close();

    // Verify card action callback using real DM open_chat_id (oc_dm_real_9) succeeds
    const cbRes = handleFeedbackCardAction(
      {
        event_id: 'evt_dm_cb_1',
        open_message_id: 'om_dm_tracker_1',
        open_chat_id: 'oc_dm_real_9',
        operator: { open_id: 'ou_dm_user_9' },
        action: { value: { action: 'openclaw_feedback', turn_id: turn.turn_id, signal: 'helpful' } },
        action_time: String(Date.now()),
      },
      cfg,
      'bill-sentinel',
    );
    expect(cbRes?.toast?.type).toBe('success');

    // Also test idle auto-finalize path attaches unified footer + feedback
    const skIdle = 'agent:bill-sentinel:feishu:group:oc_idle_fb';
    noteRunStarted({ sessionKey: skIdle, runId: 'run-idle-fb', sessionId, agentId: 'bill-sentinel' });
    observeBackgroundRunLlmMetrics(
      'output',
      {
        runId: 'run-idle-fb',
        sessionId,
        provider: 'ark',
        model: 'google/gemini-4-neon',
        usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 },
      },
      { sessionKey: skIdle, agentId: 'bill-sentinel', runId: 'run-idle-fb', sessionId },
    );
    evaluateFeishuReplyPayloadSending(
      { kind: 'block', channel: 'feishu', sessionKey: skIdle, runId: 'run-idle-fb', payload: { text: '巡检完成无异常' } },
      { channelId: 'feishu', accountId: 'bill-sentinel', conversationId: 'chat:oc_idle_fb', sessionKey: skIdle },
    );
    await feishuOutbound.sendText!({
      cfg,
      to: 'chat:oc_idle_fb',
      text: '巡检完成无异常',
      accountId: 'bill-sentinel',
    });

    scheduleBackgroundTaskCardIdleFinalize({ sessionKey: skIdle, runId: 'run-idle-fb' });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(updatedCards).toHaveLength(2);
    const idleFinalJson = JSON.stringify(updatedCards[1].card);
    expect(idleFinalJson).toContain('后台任务已完成');
    expect(idleFinalJson).toContain('ark/google/gemini-4-neon');
    expect(idleFinalJson).toContain('ocl_fb_header');
  });

  it('suppresses THUMBSUP and acknowledgment reactions from triggering AI turns when footer feedback is enabled (even for unregistered/legacy cards or nativeReactions=false)', async () => {
    const resolveReactionSpy = vi.spyOn(reactionHandlerModule, 'resolveReactionContext');
    const handleReactionSpy = vi.spyOn(reactionHandlerModule, 'handleFeishuReaction');

    // Case 1: feedback.enabled=true, nativeReactions=true, reaction on unregistered/legacy card
    const cfgOn = makeProductionLikeCfg(feedbackDbPath);
    const ctxOn = makeMonitorCtx(cfgOn, 'bill-sentinel');

    for (const emoji of ['THUMBSUP', 'THUMBSDOWN', 'DONE', 'OK', 'APPLAUSE', 'JIAYI', 'HEART']) {
      await handleReactionEvent(
        ctxOn,
        {
          app_id: 'cli_bill_sentinel',
          event_id: `evt_legacy_${emoji}`,
          message_id: 'om_legacy_unregistered_card',
          user_id: { open_id: 'ou_human_1' },
          reaction_type: { emoji_type: emoji },
          operator_type: 'user',
          action_time: String(Date.now()),
        },
        'created',
      );
    }
    expect(resolveReactionSpy).not.toHaveBeenCalled();
    expect(handleReactionSpy).not.toHaveBeenCalled();

    // Case 2: feedback.enabled=true, nativeReactions=false -> STILL suppresses THUMBSUP AI dispatch
    const cfgNativeOff = makeProductionLikeCfg(feedbackDbPath, {
      feedback: { nativeReactions: false },
    });
    const ctxNativeOff = makeMonitorCtx(cfgNativeOff, 'bill-sentinel');
    await handleReactionEvent(
      ctxNativeOff,
      {
        app_id: 'cli_bill_sentinel',
        event_id: 'evt_native_off_thumb',
        message_id: 'om_any_card',
        user_id: { open_id: 'ou_human_1' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        action_time: String(Date.now()),
      },
      'created',
    );
    expect(resolveReactionSpy).not.toHaveBeenCalled();
    expect(handleReactionSpy).not.toHaveBeenCalled();

    // Case 3: app operator reaction is ignored by feedback handler (never recorded as human feedback)
    const appRes = handleFeedbackReaction(
      {
        event_id: 'evt_app_react',
        message_id: 'om_any_card',
        user_id: { open_id: 'ou_bot_self' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'app',
        action_time: String(Date.now()),
      },
      cfgOn,
      'bill-sentinel',
      'created',
    );
    expect(appRes.handled).toBe(false);
    expect(appRes.reason).toBe('app_operator');

    // Case 4: feedback.enabled=false -> preserves legacy reaction routing
    resolveReactionSpy.mockResolvedValue(null);
    const cfgOff = makeProductionLikeCfg(feedbackDbPath, {
      feedback: { enabled: false },
    });
    const ctxOff = makeMonitorCtx(cfgOff, 'bill-sentinel');
    await handleReactionEvent(
      ctxOff,
      {
        app_id: 'cli_bill_sentinel',
        event_id: 'evt_fb_disabled_thumb',
        message_id: 'om_any_card',
        user_id: { open_id: 'ou_human_1' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        action_time: String(Date.now()),
      },
      'created',
    );
    expect(resolveReactionSpy).toHaveBeenCalledTimes(1);
  });

  it('suppresses feedback-owned reactions on bot messages in reactionNotifications=all mode via resolveReactionContext defense-in-depth', async () => {
    const cfgAll = makeProductionLikeCfg(feedbackDbPath, {
      reactionNotifications: 'all',
    });

    vi.spyOn(messageLookupModule, 'getMessageFeishu').mockResolvedValue({
      messageId: 'om_bot_legacy',
      chatId: 'oc_group_all',
      senderType: 'app',
      senderId: 'cli_bill_sentinel',
      content: 'bot answer',
      contentType: 'interactive',
    } as any);

    const resolved = await reactionHandlerModule.resolveReactionContext({
      cfg: cfgAll,
      accountId: 'bill-sentinel',
      botOpenId: 'ou_bot_self',
      event: {
        message_id: 'om_bot_legacy',
        user_id: { open_id: 'ou_human_1' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        action_time: String(Date.now()),
      } as any,
    });
    expect(resolved).toBeNull();
  });
});
