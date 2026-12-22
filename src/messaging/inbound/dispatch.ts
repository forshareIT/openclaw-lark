/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Agent dispatch for inbound Feishu messages.
 *
 * Builds the agent envelope, prepends chat history context, and
 * dispatches through the appropriate reply path (system command
 * vs. normal streaming/static flow).
 *
 * Implementation details are split across focused modules:
 * - dispatch-context.ts  — DispatchContext type, route/session/event
 * - dispatch-builders.ts — pure payload/body/envelope construction
 * - dispatch-commands.ts — system command & permission notification
 */

import type { ClawdbotConfig, RuntimeEnv } from '../../core/sdk-compat';
import type { HistoryEntry } from 'openclaw/plugin-sdk/reply-history';
import { clearHistoryEntriesIfEnabled } from 'openclaw/plugin-sdk/reply-history';
import type { MessageContext } from '../types';
import type { FeishuGroupConfig, LarkAccount } from '../../core/types';
import { larkLogger } from '../../core/lark-logger';
import * as larkTicket from '../../core/lark-ticket';
import { ticketElapsed } from '../../core/lark-ticket';
import { sanitizeFeishuMessageId } from '../../core/feishu-message-id';
import { isMessageUnavailableError, runWithMessageUnavailableGuard } from '../../core/message-unavailable';
import { FeishuEmoji, addReactionFeishu } from '../outbound/reactions';
import { createFeishuReplyDispatcher } from '../../card/reply-dispatcher';
import { clearBackgroundTaskCard } from '../../card/background-task-card';
import {
  type ActiveDispatcherEntry,
  type InboundQueueLane,
  buildQueueKey,
  isRecalledMessageOrTopic,
  registerActiveDispatcher,
  threadScopedKey,
  unregisterActiveDispatcher,
} from '../../channel/chat-queue';
import { resolveToolUseDisplayConfigAsync } from '../../card/tool-use-config';
import { isConversationStopIntent, isExplicitSteerWithBody, isLikelyAbortText } from '../../channel/abort-detect';
import { runWithBotPeerContext } from '../outbound/bot-peer-context';
import { isCommentTarget } from '../../core/comment-target';
import { SYNTHETIC_VC_CHAT_ID, isSyntheticTarget } from '../../core/synthetic-target';
import { encodeFeishuRouteTarget } from '../../core/targets';
import type { LarkClient } from '../../core/lark-client';
import { sendCommentReplyLark } from '../outbound/deliver';
import { runFeishuDoctorI18n } from '../../commands/doctor';
import { runFeishuAuthI18n } from '../../commands/auth';
import { getFeishuHelpI18n, runFeishuStartI18n } from '../../commands/index';
import { buildI18nMarkdownCard, sendCardFeishu, sendMessageFeishu } from '../outbound/send';
import {
  type BotPeerTarget,
  type FeishuReplyRouting,
  resolveBotPeerForMention,
  resolveFeishuReplyRouting,
} from './bot-content';
import { dispatchPermissionNotification, dispatchSystemCommand } from './dispatch-commands';
import {
  buildBodyForAgent,
  buildEnvelopeWithHistory,
  buildFeishuGroupSystemPrompt,
  buildFeishuIdentityFields,
  buildInboundPayload,
  buildMessageBody,
} from './dispatch-builders';
import { getSentinelStore } from './sentinel-store';
import {
  type DispatchContext,
  buildDispatchContext,
  enqueueDispatchSystemEvent,
  resolveThreadSessionKey,
} from './dispatch-context';
import type { PermissionError } from './permission';
import { mentionedBot } from './mention';
import { resolveRespondToMentionAll } from './gate';
import { resolveFeishuOrdinaryGroupTopicReply, resolveFeishuTopicId } from './policy';

const log = larkLogger('inbound/dispatch');

// ---------------------------------------------------------------------------
// Internal: normal message dispatch
// ---------------------------------------------------------------------------

/**
 * Dispatch a normal (non-command) message via the streaming card flow.
 * Cleans up consumed history entries after dispatch completes.
 *
 * Note: history cleanup is intentionally placed here and NOT in the
 * system-command path — command handlers don't consume history context,
 * so the entries should be preserved for the next normal message.
 */
/**
 * Dispatch a comment-target message via the buffered block dispatcher.
 *
 * Comment targets cannot use the streaming card flow (IM APIs don't
 * understand comment:... targets). Instead we use the SDK's buffered
 * block dispatcher with a deliver callback that sends via the Drive
 * comment reply API.
 */
async function dispatchCommentMessage(
  dc: DispatchContext,
  ctxPayload: ReturnType<typeof LarkClient.runtime.channel.reply.finalizeInboundContext>,
  skillFilter?: string[],
): Promise<void> {
  const effectiveSessionKey = dc.threadSessionKey ?? dc.route.sessionKey;
  dc.log(`feishu[${dc.account.accountId}]: dispatching comment reply (session=${effectiveSessionKey})`);
  log.info(`dispatching comment reply (session=${effectiveSessionKey})`);

  let delivered = false;

  await dc.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: ctxPayload,
    cfg: dc.accountScopedCfg,
    dispatcherOptions: {
      deliver: async (payload) => {
        const text = payload.text?.trim() ?? '';
        if (!text || text === 'NO_REPLY') return;
        await sendCommentReplyLark({
          cfg: dc.accountScopedCfg,
          to: dc.ctx.chatId,
          text,
          accountId: dc.account.accountId,
        });
        delivered = true;
      },
      onSkip: (_payload, info) => {
        if (info.reason !== 'silent') {
          dc.log(`feishu[${dc.account.accountId}]: comment reply skipped (reason=${info.reason})`);
        }
      },
      onError: (err, info) => {
        dc.error(`feishu[${dc.account.accountId}]: comment ${info.kind} reply failed: ${String(err)}`);
      },
    },
    replyOptions: {
      ...(skillFilter ? { skillFilter } : {}),
    },
  });

  dc.log(`feishu[${dc.account.accountId}]: comment dispatch complete (delivered=${delivered})`);
  log.info(`comment dispatch complete (delivered=${delivered}, elapsed=${ticketElapsed()}ms)`);
}

/**
 * Dispatch a synthetic-target message via the buffered block dispatcher
 * while discarding every delivered payload.
 *
 * Synthetic contexts (e.g. VC meeting-invited) trigger the agent for its
 * side-effects (tool calls) — they do not correspond to a real IM chat,
 * so any text / card the agent emits must be dropped instead of being
 * sent as a DM to whatever open_id happens to be in ctx.chatId.
 */
async function dispatchSyntheticMessage(
  dc: DispatchContext,
  ctxPayload: ReturnType<typeof LarkClient.runtime.channel.reply.finalizeInboundContext>,
  skillFilter?: string[],
): Promise<void> {
  const effectiveSessionKey = dc.threadSessionKey ?? dc.route.sessionKey;
  const isVcSynthetic = dc.ctx.chatId === SYNTHETIC_VC_CHAT_ID;
  let deliveredFinalToSender = false;
  dc.log(
    `feishu[${dc.account.accountId}]: dispatching synthetic reply (session=${effectiveSessionKey}, target=${dc.ctx.chatId})`,
  );
  log.info(`dispatching synthetic reply (session=${effectiveSessionKey})`);

  await dc.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: ctxPayload,
    cfg: dc.accountScopedCfg,
    dispatcherOptions: {
      deliver: async (payload, info) => {
        const text = payload.text?.trim() ?? '';
        const preview = text.slice(0, 120);

        // VC invited flows intentionally keep the synthetic target to avoid
        // leaking intermediate tool output to IM, but the final business
        // result should be explicitly notified to the inviter.
        //
        // Important: this DM is only a transport bridge for the final text.
        // It does not rebind the inviter's DM conversation to the synthetic
        // meeting-scoped session; later DM replies will still be routed by the
        // normal OpenClaw DM session rules.
        if (isVcSynthetic && info.kind === 'final' && text && text !== 'NO_REPLY' && !deliveredFinalToSender) {
          deliveredFinalToSender = true;
          try {
            await sendMessageFeishu({
              cfg: dc.accountScopedCfg,
              to: dc.ctx.senderId,
              text,
              accountId: dc.account.accountId,
            });
            dc.log(
              `feishu[${dc.account.accountId}]: synthetic VC final delivered explicitly to sender=${dc.ctx.senderId}, preview="${preview}"`,
            );
            return;
          } catch (err) {
            deliveredFinalToSender = false;
            dc.error(
              `feishu[${dc.account.accountId}]: synthetic VC final delivery failed to sender=${dc.ctx.senderId}: ${String(err)}`,
            );
          }
        }

        if (info.kind === 'final') {
          dc.log(`feishu[${dc.account.accountId}]: synthetic final payload dropped (target=${dc.ctx.chatId})`);
        }
      },
      onSkip: (_payload, info) => {
        if (info.reason !== 'silent') {
          dc.log(`feishu[${dc.account.accountId}]: synthetic reply skipped (reason=${info.reason})`);
        }
      },
      onError: (err, info) => {
        dc.error(`feishu[${dc.account.accountId}]: synthetic ${info.kind} reply failed: ${String(err)}`);
      },
    },
    replyOptions: {
      ...(skillFilter ? { skillFilter } : {}),
    },
  });

  dc.log(`feishu[${dc.account.accountId}]: synthetic dispatch complete (elapsed=${ticketElapsed()}ms)`);
}

const QUEUED_FOLLOWUP_DROPPED_NOTICE =
  '当前话题排队消息已满，这条请求未被执行，请稍后重新发送。';
const QUEUED_FOLLOWUP_COALESCED_NOTICE =
  '该消息已与同话题后续消息合并处理，请查看最新回复卡片。';

interface QueuedFollowupReplyBatch {
  kind?: string;
  runId?: string;
  originatingChannel?: string;
  payloads?: Array<Record<string, unknown>>;
  completion?: {
    kind?: 'progress' | 'completed' | 'failed' | 'aborted';
    error?: string;
    allowCanvasOnly?: boolean;
  };
}

async function acknowledgeNormalSteerWithReaction(dc: DispatchContext, replyToMessageId?: string): Promise<void> {
  if (isCommentTarget(dc.ctx?.chatId) || isSyntheticTarget(dc.ctx?.chatId)) {
    return;
  }
  const targetMessageId =
    sanitizeFeishuMessageId(dc.ctx?.messageId) ?? sanitizeFeishuMessageId(replyToMessageId);
  if (!targetMessageId) {
    return;
  }
  try {
    await runWithMessageUnavailableGuard({
      messageId: targetMessageId,
      operation: `im.messageReaction.create(normal-steer-ack:${FeishuEmoji.GET})`,
      fn: () =>
        addReactionFeishu({
          cfg: dc.accountScopedCfg,
          messageId: targetMessageId,
          emojiType: FeishuEmoji.GET,
          accountId: dc.account.accountId,
        }),
    });
    dc.log(`feishu[${dc.account.accountId}]: added steer ack reaction (${FeishuEmoji.GET}) on ${targetMessageId}`);
  } catch (err) {
    if (isMessageUnavailableError(err)) {
      return;
    }
    log.warn(`failed to add normal steer ack reaction on ${targetMessageId}: ${String(err)}`);
  }
}

async function dispatchNormalMessage(
  dc: DispatchContext,
  ctxPayload: ReturnType<typeof LarkClient.runtime.channel.reply.finalizeInboundContext>,
  routing: FeishuReplyRouting,
  chatHistories: Map<string, HistoryEntry[]> | undefined,
  historyKey: string | undefined,
  historyLimit: number,
  replyToMessageId?: string,
  skillFilter?: string[],
  skipTyping?: boolean,
  botPeer?: BotPeerTarget,
): Promise<void> {
  // Synthetic targets (e.g. VC meeting-invited) have no real IM peer to
  // deliver replies to. Route them through the buffered block dispatcher
  // with a deliver() that drops every payload — the agent still runs
  // (tool calls, side-effects) but produces no outbound IM traffic.
  if (isSyntheticTarget(dc.ctx.chatId)) {
    await dispatchSyntheticMessage(dc, ctxPayload, skillFilter);
    return;
  }

  // Comment targets bypass the streaming card / IM flow entirely —
  // route through the Drive comment reply API.
  if (isCommentTarget(dc.ctx.chatId)) {
    await dispatchCommentMessage(dc, ctxPayload, skillFilter);
    return;
  }

  // Abort messages should never create streaming cards — dispatch via the
  // plain-text system-command path so the SDK's abort handler can reply
  // without touching CardKit.
  if (isLikelyAbortText(dc.ctx.content?.trim() ?? '')) {
    dc.log(`feishu[${dc.account.accountId}]: abort message detected, using plain-text dispatch`);
    log.info('abort message detected, using plain-text dispatch');
    await dispatchSystemCommand(dc, ctxPayload, replyToMessageId);
    return;
  }

  const effectiveSessionKey = dc.threadSessionKey ?? dc.route.sessionKey;
  const toolUseDisplay = await resolveToolUseDisplayConfigAsync({
    cfg: dc.accountScopedCfg,
    feishuCfg: dc.account.config,
    agentId: dc.route.agentId,
    sessionKey: effectiveSessionKey,
    body: dc.ctx.content,
  });
  if (
    isRecalledMessageOrTopic({
      accountId: dc.account.accountId,
      chatId: dc.ctx.chatId,
      messageId: dc.ctx.messageId,
      sourceMessageId: dc.ctx.messageId,
      rootMessageId: dc.ctx.rootId,
      threadId: dc.ctx.threadId,
    })
  ) {
    dc.log(
      'feishu[' + dc.account.accountId + ']: source message/topic was recalled before agent dispatch; dropping turn',
    );
    return;
  }

  const {
    dispatcher,
    replyOptions,
    markDispatchIdle,
    markFullyComplete,
    abortCard,
    suppressDelivery,
    bindPreparedRunId,
    enterQueuedFollowup,
    activateQueuedFollowup,
    deliverQueuedFollowupPayload,
    failQueuedFollowup,
    dropQueuedFollowup,
  } = createFeishuReplyDispatcher({
    cfg: dc.accountScopedCfg,
    agentId: dc.route.agentId,
    chatId: dc.ctx.chatId,
    sessionKey: effectiveSessionKey,
    replyToMessageId: replyToMessageId ?? dc.ctx.messageId,
    accountId: dc.account.accountId,
    chatType: dc.ctx.chatType,
    skipTyping,
    replyInThread: routing.replyInThread,
    threadId: routing.threadId,
    sourceMessageId: dc.ctx.messageId,
    sourceText: dc.ctx.content,
    requesterId: dc.ctx.senderId,
    skillFilter,
    toolUseDisplay,
  });

  let queueKey: string | undefined;
  let activeEntry: ActiveDispatcherEntry | undefined;
  let queuedFollowupOwned = false;
  let queuedBatchSettled = false;
  let followupDispositionDropped = false;
  let preparedRunId: string | undefined;
  let queuedActivationChain: Promise<void> = Promise.resolve();

  const tryGetCurrentTicket = (): larkTicket.LarkTicket | undefined => {
    try {
      const fn = (larkTicket as Record<string, unknown>).getTicket;
      return typeof fn === 'function' ? (fn as () => larkTicket.LarkTicket | undefined)() : undefined;
    } catch {
      return undefined;
    }
  };

  const tryWithTicket = <T>(ticket: larkTicket.LarkTicket, fn: () => Promise<T>): Promise<T> => {
    try {
      const runWith = (larkTicket as Record<string, unknown>).withTicket;
      if (typeof runWith === 'function') {
        return Promise.resolve(
          (runWith as (t: larkTicket.LarkTicket, cb: () => Promise<T>) => T | Promise<T>)(ticket, fn),
        );
      }
    } catch {
      // Partial test mocks may omit withTicket; fall through cleanly.
    }
    return fn();
  };

  const capturedTicket: larkTicket.LarkTicket = tryGetCurrentTicket() ?? {
    messageId: dc.ctx.messageId,
    chatId: dc.ctx.chatId,
    accountId: dc.account.accountId,
    startTime: Date.now(),
    senderOpenId: dc.ctx.senderId,
    chatType: dc.ctx.chatType,
    threadId: routing.threadId ?? dc.ctx.threadId,
  };

  // Attach the resolved bot-peer (if any) so the outbound `ensureMention`
  // backstop can guarantee an @ even when the LLM forgets. Resolved by the
  // caller (dispatchToAgent) and decoupled from thread routing. Undefined →
  // pure no-op.
  const withBotPeer = botPeer
    ? <T>(fn: () => Promise<T>): Promise<T> => runWithBotPeerContext(botPeer, fn)
    : <T>(fn: () => Promise<T>): Promise<T> => fn();

  const withInboundScope = <T>(fn: () => Promise<T>): Promise<T> =>
    tryWithTicket(capturedTicket, () => withBotPeer(fn));

  const supportsQueuedFollowupOwnership =
    typeof enterQueuedFollowup === 'function' &&
    typeof activateQueuedFollowup === 'function' &&
    typeof deliverQueuedFollowupPayload === 'function';

  const unregisterCurrentEntry = (): void => {
    if (queueKey && activeEntry) {
      unregisterActiveDispatcher(queueKey, activeEntry);
    }
  };

  const clearConsumedGroupHistory = (): void => {
    if (dc.isGroup && historyKey && chatHistories) {
      clearHistoryEntriesIfEnabled({
        historyMap: chatHistories,
        historyKey,
        limit: historyLimit,
      });
    }
  };

  const abortController = new AbortController();

  const scheduleQueuedActivation = (runId?: string): Promise<void> => {
    queuedActivationChain = queuedActivationChain
      .then(async () => {
        if (queuedBatchSettled || followupDispositionDropped || abortController.signal.aborted) {
          return;
        }
        if (activeEntry) {
          activeEntry.isQueuedFollowup = false;
        }
        await withInboundScope(async () => {
          await activateQueuedFollowup?.({ runId, sessionKey: effectiveSessionKey });
        });
      })
      .catch((err) => {
        log.warn(`failed to activate queued followup card: ${String(err)}`);
      });
    return queuedActivationChain;
  };

  const onPreparedAgentRunStart = (info?: { runId?: string }): void => {
    const startedRunId = typeof info?.runId === 'string' && info.runId.trim() ? info.runId.trim() : undefined;
    if (startedRunId) {
      preparedRunId = startedRunId;
    }
    if (queuedFollowupOwned) {
      void scheduleQueuedActivation(startedRunId);
      return;
    }
    if (startedRunId) {
      bindPreparedRunId?.(startedRunId, effectiveSessionKey);
    }
  };

  const onFollowupQueueDisposition = (reason?: string): void => {
    if (queuedBatchSettled) return;
    followupDispositionDropped = true;
    queuedBatchSettled = true;
    unregisterCurrentEntry();
    log.warn(`queued followup dropped by core queue policy (reason=${reason ?? 'unknown'})`);
    dc.log(`feishu[${dc.account.accountId}]: queued followup dropped (reason=${reason ?? 'unknown'})`);
    void withInboundScope(async () => {
      if (typeof dropQueuedFollowup === 'function') {
        await dropQueuedFollowup(QUEUED_FOLLOWUP_DROPPED_NOTICE);
      } else {
        suppressDelivery(`followup_queue_dropped:${reason ?? 'unknown'}`);
      }
    }).catch((err) => {
      log.warn(`failed to finalize dropped queued followup card: ${String(err)}`);
    });
  };

  const onQueuedFollowupReplyBatch = supportsQueuedFollowupOwnership
    ? Object.assign(
        async (batch: QueuedFollowupReplyBatch): Promise<void> => {
          const completionKind = batch?.completion?.kind ?? 'completed';
          const payloads = Array.isArray(batch?.payloads) ? batch.payloads : [];

          if (completionKind === 'progress') {
            if (queuedBatchSettled || abortController.signal.aborted) return;
            await withInboundScope(async () => {
              if (!preparedRunId && batch?.runId) {
                preparedRunId = batch.runId;
                await scheduleQueuedActivation(batch.runId);
              } else {
                await queuedActivationChain;
              }
              for (const payload of payloads) {
                await deliverQueuedFollowupPayload(payload, { kind: 'block' });
              }
            });
            return;
          }

          if (queuedBatchSettled) return;
          queuedBatchSettled = true;
          try {
            await queuedActivationChain;
            if (abortController.signal.aborted) {
              suppressDelivery('source_message_recalled');
              return;
            }
            await withInboundScope(async () => {
              if (completionKind === 'aborted') {
                await abortCard();
                return;
              }
              if (completionKind === 'failed') {
                const err = new Error(batch?.completion?.error || '本轮处理失败，请重试。');
                if (typeof failQueuedFollowup === 'function') {
                  await failQueuedFollowup(err);
                } else {
                  suppressDelivery('queued_followup_failed');
                }
                return;
              }
              // Coalesced earlier source in `collect` mode: never ran its own
              // turn and receives empty payloads when the combined turn settles.
              if (payloads.length === 0 && !preparedRunId) {
                if (typeof dropQueuedFollowup === 'function') {
                  await dropQueuedFollowup(QUEUED_FOLLOWUP_COALESCED_NOTICE);
                } else {
                  suppressDelivery('queued_followup_coalesced');
                }
                return;
              }
              for (const payload of payloads) {
                await deliverQueuedFollowupPayload(payload, { kind: 'final' });
              }
              const deliberateSilent = payloads.length === 0;
              if (deliberateSilent) {
                markFullyComplete({ deliberateSilent: true });
              } else {
                markFullyComplete();
              }
              await dispatcher.waitForIdle();
              await markDispatchIdle();
              clearConsumedGroupHistory();
              dc.log(
                `feishu[${dc.account.accountId}]: queued followup dispatch complete (replies=${payloads.length}, runId=${batch?.runId ?? preparedRunId ?? '-'})`,
              );
              log.info(
                `queued followup dispatch complete (replies=${payloads.length}, runId=${batch?.runId ?? preparedRunId ?? '-'})`,
              );
            });
          } finally {
            unregisterCurrentEntry();
          }
        },
        {
          ownsCompletion: (channel?: string) => (channel ?? '').trim().toLowerCase() === 'feishu',
        },
      )
    : undefined;

  try {
    await withBotPeer(() =>
      dc.core.channel.reply.withReplyDispatcher({
        dispatcher,
        run: async () => {
          try {
            queueKey = buildQueueKey(dc.account.accountId, dc.ctx.chatId, dc.ctx.threadId);
            activeEntry = {
              accountId: dc.account.accountId,
              chatId: dc.ctx.chatId,
              sourceMessageId: dc.ctx.messageId,
              rootMessageId: dc.ctx.rootId,
              threadId: dc.ctx.threadId,
              requesterId: dc.ctx.senderId,
              isQueuedFollowup: false,
              abortCard,
              abortController,
              suppressDelivery,
            };
            if (!registerActiveDispatcher(queueKey, activeEntry)) {
              dc.log(
                'feishu[' + dc.account.accountId + ']: source message/topic was recalled during dispatcher setup; dropping turn',
              );
              return;
            }

            dc.log(`feishu[${dc.account.accountId}]: dispatching to agent (session=${effectiveSessionKey})`);
            log.info(`dispatching to agent (session=${effectiveSessionKey})`);

            const dispatchResult = await withBotPeer(() =>
              dc.core.channel.reply.dispatchReplyFromConfig({
                ctx: ctxPayload,
                cfg: dc.accountScopedCfg,
                dispatcher,
                replyOptions: {
                  ...replyOptions,
                  abortSignal: abortController.signal,
                  onPreparedAgentRunStart,
                  ...(supportsQueuedFollowupOwnership
                    ? {
                        onFollowupQueueDisposition,
                        onQueuedFollowupReplyBatch,
                      }
                    : {}),
                  ...(skillFilter ? { skillFilter } : {}),
                } as Record<string, unknown>,
              }),
            );
            const { queuedFinal, counts } = dispatchResult;
            const deferredToActiveRun = (dispatchResult as { deferredToActiveRun?: string } | undefined)
              ?.deferredToActiveRun;

            if (deferredToActiveRun && !queuedFinal && counts.final === 0) {
              if (deferredToActiveRun === 'followup' && supportsQueuedFollowupOwnership) {
                if (followupDispositionDropped || queuedBatchSettled || abortController.signal.aborted) {
                  dc.log(
                    `feishu[${dc.account.accountId}]: deferred followup already settled before return (aborted=${abortController.signal.aborted}, dropped=${followupDispositionDropped})`,
                  );
                  return;
                }
                queuedFollowupOwned = true;
                if (preparedRunId) {
                  await scheduleQueuedActivation(preparedRunId);
                } else {
                  activeEntry.isQueuedFollowup = true;
                  await enterQueuedFollowup();
                }
                dc.log(
                  `feishu[${dc.account.accountId}]: dispatch queued as followup with live card ownership (preparedRunId=${preparedRunId ?? '-'}, replies=${counts.final})`,
                );
                log.info(
                  `dispatch queued as followup with live card ownership (elapsed=${ticketElapsed()}ms)`,
                );
                return;
              }
              // Core absorbed this turn into an active run (`steer`) — or this
              // dispatcher lacks queued-followup ownership hooks. Suppress this
              // competing card immediately so onIdle never emits an empty-reply
              // error card.
              suppressDelivery(`deferred_to_active_run:${deferredToActiveRun}`);
              if (deferredToActiveRun === 'steer') {
                await acknowledgeNormalSteerWithReaction(dc, replyToMessageId);
              }
              dc.log(
                `feishu[${dc.account.accountId}]: dispatch deferred to active run (mode=${deferredToActiveRun}, replies=${counts.final})`,
              );
              log.info(
                `dispatch deferred to active run (mode=${deferredToActiveRun}, elapsed=${ticketElapsed()}ms)`,
              );
              return;
            }

            await withBotPeer(() => dispatcher.waitForIdle());
            const dispatchMeta = dispatchResult as
              | { deliberateSilentTerminalReply?: boolean; beforeAgentRunBlocked?: unknown }
              | undefined;
            const deliberateSilent =
              dispatchMeta?.deliberateSilentTerminalReply === true && !dispatchMeta?.beforeAgentRunBlocked;
            if (deliberateSilent) {
              markFullyComplete({ deliberateSilent: true });
            } else {
              markFullyComplete();
            }

            clearConsumedGroupHistory();

            dc.log(`feishu[${dc.account.accountId}]: dispatch complete (queuedFinal=${queuedFinal}, replies=${counts.final})`);
            log.info(`dispatch complete (replies=${counts.final}, elapsed=${ticketElapsed()}ms)`);
          } finally {
            if (!queuedFollowupOwned) {
              // Drain deliveries and terminal card work before releasing the core lease.
              await dispatcher.waitForIdle();
              await markDispatchIdle();
            }
          }
        },
      }),
    );
  } finally {
    if (!queuedFollowupOwned) {
      unregisterCurrentEntry();
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function dispatchToAgent(params: {
  ctx: MessageContext;
  permissionError?: PermissionError;
  mediaPayload: Record<string, unknown>;
  /** Additional structured metadata for synthetic or event-driven inbound flows. */
  extraInboundFields?: Record<string, unknown>;
  quotedContent?: string;
  account: LarkAccount;
  /** account 级别的 ClawdbotConfig（channels.feishu 已替换为 per-account 合并后的配置） */
  accountScopedCfg: ClawdbotConfig;
  runtime?: RuntimeEnv;
  chatHistories?: Map<string, HistoryEntry[]>;
  historyLimit: number;
  /** Override the message ID used for reply threading.  When set, the
   *  reply-dispatcher uses this ID for typing indicators and card replies
   *  instead of ctx.messageId (which may be a synthetic ID). */
  replyToMessageId?: string;
  /** When set, controls whether the sender is authorized to execute
   *  control commands.  Computed by the handler via the SDK's access
   *  group command gating system. */
  commandAuthorized?: boolean;
  /** Per-group configuration for skills, systemPrompt, etc. */
  groupConfig?: FeishuGroupConfig;
  /** Default group configuration from the "*" wildcard entry. */
  defaultGroupConfig?: FeishuGroupConfig;
  topicReply?: boolean;
  topicId?: string;
  /** When true, the reply dispatcher skips typing indicators. */
  skipTyping?: boolean;
  /** The receiving bot's own open_id, used for self-identity injection. */
  botOpenId?: string;
  /** Inbound queue lane chosen by event-handlers ('main' | 'control' | 'btw'). */
  inboundQueueLane?: InboundQueueLane;
}): Promise<void> {
  const topicReply =
    typeof params.topicReply === 'boolean'
      ? params.topicReply
      : params.ctx.chatType === 'group' &&
        (await resolveFeishuOrdinaryGroupTopicReply({
          cfg: params.accountScopedCfg,
          chatId: params.ctx.chatId,
          accountId: params.account.accountId,
          groupConfig: params.groupConfig,
          defaultConfig: params.defaultGroupConfig,
          accountFeishuCfg: params.account.config,
        }));
  const topicId =
    params.topicId ||
    resolveFeishuTopicId({
      topicReply,
      rootId: params.ctx.rootId,
      threadId: params.ctx.threadId,
      messageId: params.ctx.messageId,
    });
  if (topicReply && topicId) {
    params = { ...params, ctx: { ...params.ctx, threadId: topicId } };
  }

  // 1. Derive shared context (including route resolution + system event)
  const dc = buildDispatchContext(params);

  // 1a. Reply routing: handles topic-group thread inference (may mutate dc)
  //     and bot-peer suppression for bot→bot group scenarios (#32980).
  //     See src/messaging/inbound/bot-content.ts for the full rationale.
  const replyInThreadConfig =
    (topicReply || params.groupConfig?.replyInThread) ??
    params.defaultGroupConfig?.replyInThread ??
    dc.account.config?.replyInThread;
  const routing = await resolveFeishuReplyRouting(dc, { replyInThreadConfig });

  // 1b. Resolve thread session isolation (async: may query group info API)
  if (dc.isThread && dc.ctx.threadId) {
    dc.threadSessionKey = topicReply
      ? threadScopedKey(dc.route.sessionKey, dc.ctx.threadId)
      : await resolveThreadSessionKey({
          accountScopedCfg: dc.accountScopedCfg,
          account: dc.account,
          chatId: dc.ctx.chatId,
          threadId: dc.ctx.threadId,
          baseSessionKey: dc.route.sessionKey,
        });
  }
  enqueueDispatchSystemEvent(dc);

  // Consume any pending mention sentinels for this thread. Take and
  // delete is one shot per inbound — capture once, hand to both body
  // builders below.
  const sentinelKey = threadScopedKey(dc.ctx.chatId, dc.isThread ? dc.ctx.threadId : undefined);
  const sentinels = getSentinelStore(dc.account.accountId).consumeSentinels(sentinelKey);

  // 3. Build annotated message body
  const messageBody = buildMessageBody(params.ctx, params.quotedContent, sentinels);

  // 4. Permission-error notification (optional side-effect).
  //    Isolated so a failure here does not block the main message dispatch.
  //    Skipped for comment targets: the streaming card dispatcher inside
  //    dispatchPermissionNotification sends via IM APIs which don't
  //    understand comment:... targets.
  if (params.permissionError && !isCommentTarget(dc.ctx.chatId)) {
    try {
      await dispatchPermissionNotification(dc, params.permissionError, params.replyToMessageId);
    } catch (err) {
      dc.error(`feishu[${dc.account.accountId}]: permission notification failed, continuing: ${String(err)}`);
    }
  }

  // 5. Build main envelope (with group chat history)
  const { combinedBody, historyKey } = buildEnvelopeWithHistory(
    dc,
    messageBody,
    params.chatHistories,
    params.historyLimit,
  );

  // 6. Build BodyForAgent with mention annotation (if any).
  //    SDK >= 2026.2.10 no longer falls back to Body for BodyForAgent,
  //    so we must set it explicitly to preserve the annotation.
  const bodyForAgent = buildBodyForAgent(params.ctx, sentinels);

  // 7. Build InboundHistory for SDK metadata injection (>= 2026.2.10).
  //    The SDK's buildInboundUserContextPrefix renders these as structured
  //    JSON blocks; earlier SDK versions simply ignore unknown fields.
  const threadHistoryKey = threadScopedKey(dc.ctx.chatId, dc.isThread ? dc.ctx.threadId : undefined);
  const inboundHistory =
    dc.isGroup && params.chatHistories && params.historyLimit > 0
      ? (params.chatHistories.get(threadHistoryKey) ?? []).map((entry) => ({
          sender: entry.sender,
          body: entry.body,
          timestamp: entry.timestamp ?? Date.now(),
        }))
      : undefined;

  // 8. Build inbound context payload
  const isBareNewOrReset = /^\/(?:new|reset)\s*$/i.test((params.ctx.content ?? '').trim());
  const configuredGroupPrompt = dc.isGroup
    ? params.groupConfig?.systemPrompt?.trim() || params.defaultGroupConfig?.systemPrompt?.trim() || undefined
    : undefined;
  // In group chats, always inject bot-at-bot guidance (self open_id + @
  // delivery rules + loop hygiene), merged with any operator-configured
  // group prompt. Complements the deterministic ensureMention safety net.
  const effectiveGroupReplyStyle =
    params.groupConfig?.groupReplyStyle ??
    params.defaultGroupConfig?.groupReplyStyle ??
    dc.account.config?.groupReplyStyle ??
    'direct-parity';
  const allowBotFrom = [
    ...(params.groupConfig?.allowBotFrom ?? []),
    ...(params.defaultGroupConfig?.allowBotFrom ?? []),
    ...(dc.account.config?.allowBotFrom ?? []),
  ].map((entry) => String(entry));
  const senderIsAllowlistedBot = Boolean(
    params.ctx.senderIsBot &&
      allowBotFrom.length > 0 &&
      (allowBotFrom.includes(params.ctx.senderId) ||
        (params.ctx.senderAppId && allowBotFrom.includes(params.ctx.senderAppId))),
  );
  const groupSystemPrompt = dc.isGroup
    ? buildFeishuGroupSystemPrompt(configuredGroupPrompt, params.botOpenId, {
        groupReplyStyle: effectiveGroupReplyStyle,
        isThread: dc.isThread,
        senderIsAllowlistedBot,
      })
    : undefined;
  const originatingTo =
    isBareNewOrReset && dc.isThread
      ? encodeFeishuRouteTarget({
          target: dc.feishuTo,
          replyToMessageId: params.replyToMessageId ?? params.ctx.messageId,
          threadId: dc.ctx.threadId,
        })
      : undefined;
  const ctxPayload = buildInboundPayload(dc, {
    body: combinedBody,
    bodyForAgent,
    rawBody: params.ctx.content,
    commandBody: params.ctx.content,
    originatingTo,
    senderName: params.ctx.senderName ?? params.ctx.senderId,
    senderId: params.ctx.senderId,
    messageSid: params.ctx.messageId,
    wasMentioned:
      mentionedBot(params.ctx) ||
      (params.ctx.mentionAll &&
        resolveRespondToMentionAll({
          groupConfig: params.groupConfig,
          defaultConfig: params.defaultGroupConfig,
          accountFeishuCfg: params.account.config,
        })),
    replyToBody: params.quotedContent,
    inboundHistory,
    extraFields: {
      ...params.mediaPayload,
      ...(params.extraInboundFields ?? {}),
      ...buildFeishuIdentityFields(params.ctx, params.botOpenId),
      ...(groupSystemPrompt ? { GroupSystemPrompt: groupSystemPrompt } : {}),
      ...(dc.ctx.threadId ? { MessageThreadId: dc.ctx.threadId } : {}),
    },
  });

  // 9a. Intercept /feishu commands for i18n multi-locale card dispatch
  //     Must run BEFORE the SDK command check — the SDK does not recognise
  //     plugin-registered commands via isControlCommandMessage, so
  //     /feishu_* falls through to the AI agent otherwise.
  //     Skipped for comment targets: comment text won't match /feishu_*
  //     patterns in practice, and sendCardFeishu/sendMessageFeishu can't
  //     deliver to comment:... targets.
  const contentTrimmed = (params.ctx.content ?? '').trim();
  const isCommentFlow = isCommentTarget(dc.ctx.chatId);
  const isDoctorCommand = !isCommentFlow && /^\/feishu[_ ]doctor\s*$/i.test(contentTrimmed);
  const isAuthCommand = !isCommentFlow && /^\/feishu[_ ](?:auth|onboarding)\s*$/i.test(contentTrimmed);
  const isStartCommand = !isCommentFlow && /^\/feishu[_ ]start\s*$/i.test(contentTrimmed);
  const isHelpCommand = !isCommentFlow && /^\/feishu(?:[_ ]help)?\s*$/i.test(contentTrimmed);

  const i18nCommandName = isDoctorCommand
    ? 'doctor'
    : isAuthCommand
      ? 'auth'
      : isStartCommand
        ? 'start'
        : isHelpCommand
          ? 'help'
          : null;

  if (i18nCommandName) {
    dc.log(`feishu[${dc.account.accountId}]: ${i18nCommandName} command detected, using i18n dispatch`);
    log.info(`${i18nCommandName} command detected, using i18n dispatch`);
    try {
      let i18nTexts: Record<string, string>;
      if (isDoctorCommand) {
        i18nTexts = await runFeishuDoctorI18n(dc.accountScopedCfg, dc.account.accountId);
      } else if (isAuthCommand) {
        i18nTexts = await runFeishuAuthI18n(dc.accountScopedCfg);
      } else if (isStartCommand) {
        i18nTexts = runFeishuStartI18n(dc.accountScopedCfg);
      } else {
        i18nTexts = getFeishuHelpI18n();
      }
      const card = buildI18nMarkdownCard(i18nTexts);
      await sendCardFeishu({
        cfg: dc.accountScopedCfg,
        to: dc.ctx.chatId,
        card,
        replyToMessageId: params.replyToMessageId ?? dc.ctx.messageId,
        accountId: dc.account.accountId,
        replyInThread: routing.replyInThread,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      dc.error(`feishu[${dc.account.accountId}]: ${i18nCommandName} i18n dispatch failed: ${errMsg}`);
      await sendMessageFeishu({
        cfg: dc.accountScopedCfg,
        to: dc.ctx.chatId,
        text: `${i18nCommandName} failed: ${errMsg}`,
        replyToMessageId: params.replyToMessageId ?? dc.ctx.messageId,
        accountId: dc.account.accountId,
        replyInThread: routing.replyInThread,
      });
    }
    return;
  }

  // 8. Dispatch: system command vs. normal message
  //    Comment targets always go to normal dispatch — system command
  //    delivery uses sendMessageFeishu which can't reach comment threads.
  //    When `/steer <message>` (or `/tell <message>`) arrives while no main
  //    turn is active (enqueued on the main lane), OpenClaw core strips the
  //    command prefix and starts a normal agent turn; route authorized idle
  //    steer turns through dispatchNormalMessage so they receive the full
  //    Feishu streaming card and active-dispatcher lifecycle instead of raw
  //    plain-text command delivery.
  const isCommand =
    !isCommentFlow && dc.core.channel.commands.isControlCommandMessage(params.ctx.content, params.accountScopedCfg);
  const shouldDispatchIdleSteerAsNormal =
    isCommand &&
    params.commandAuthorized !== false &&
    params.inboundQueueLane !== 'control' &&
    isExplicitSteerWithBody(contentTrimmed);

  // Resolve per-group skill filter (per-group > default "*")
  const skillFilter = dc.isGroup ? (params.groupConfig?.skills ?? params.defaultGroupConfig?.skills) : undefined;

  if (isCommand && !shouldDispatchIdleSteerAsNormal) {
    await dispatchSystemCommand(dc, ctxPayload, params.replyToMessageId);
    // /new and /reset explicitly start a new session — clear pending history and any active background tracker card
    if (isBareNewOrReset) {
      clearBackgroundTaskCard({
        sessionKey: dc.threadSessionKey ?? dc.route.sessionKey,
        accountId: dc.account.accountId,
        chatId: dc.ctx.chatId,
        threadId: dc.ctx.threadId,
      });
    }
    if (isBareNewOrReset && dc.isGroup && historyKey && params.chatHistories) {
      clearHistoryEntriesIfEnabled({
        historyMap: params.chatHistories,
        historyKey,
        limit: params.historyLimit,
      });
    }
  } else {
    // Normal message dispatch; history cleanup happens inside.
    // System commands intentionally skip history cleanup — command handlers
    // don't consume history context, so entries are preserved for the next
    // normal message.
    // A human asking the bots to stop ("中断对话", "stop talking", …) must NOT
    // get a forced peer-@: the deterministic ensureMention backstop would
    // re-wake the peer bot and defeat the interruption. Skip peer resolution
    // on stop-intent; the kickoff/continue path ("你们辩论") is unaffected.
    const botPeer = isConversationStopIntent(dc.ctx.content ?? '')
      ? undefined
      : resolveBotPeerForMention({
          isGroup: dc.isGroup,
          senderIsBot: dc.ctx.senderIsBot,
          senderId: dc.ctx.senderId,
          senderName: dc.ctx.senderName ?? undefined,
          mentions: dc.ctx.mentions,
          botOpenId: params.botOpenId,
        });
    await dispatchNormalMessage(
      dc,
      ctxPayload,
      routing,
      params.chatHistories,
      historyKey,
      params.historyLimit,
      params.replyToMessageId,
      skillFilter,
      params.skipTyping,
      botPeer,
    );
  }
}
