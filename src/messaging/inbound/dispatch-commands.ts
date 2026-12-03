/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * System command and permission notification dispatch for inbound messages.
 *
 * Handles control commands (/help, /reset, etc.) via plain-text delivery
 * and permission-error notifications via the streaming card flow.
 */
import * as lark_logger_1 from '../../core/lark-logger.js';
import * as lark_ticket_1 from '../../core/lark-ticket.js';
import * as reply_dispatcher_1 from '../../card/reply-dispatcher.js';
import * as abort_detect_1 from '../../channel/abort-detect.js';
import * as chat_queue_1 from '../../channel/chat-queue.js';
import * as comment_target_1 from '../../core/comment-target.js';
import * as synthetic_target_1 from '../../core/synthetic-target.js';
import * as feishu_message_id_1 from '../../core/feishu-message-id.js';
import * as message_unavailable_1 from '../../core/message-unavailable.js';
import * as reactions_1 from '../outbound/reactions.js';
import * as send_1 from '../outbound/send.js';
import * as dispatch_builders_1 from './dispatch-builders.js';
const log = (0, lark_logger_1.larkLogger)('inbound/dispatch-commands');
const STEER_ACK_EMOJI_TYPE = reactions_1.FeishuEmoji.GET;
// ---------------------------------------------------------------------------
// Permission error notification
// ---------------------------------------------------------------------------
/**
 * Dispatch a permission-error notification to the agent so it can
 * inform the user about the missing Feishu API scope.
 */
async function dispatchPermissionNotification(dc: any, permissionError: any, replyToMessageId: any) {
  const grantUrl = permissionError.grantUrl ?? '';
  const permissionNotifyBody = `[System: The bot encountered a Feishu API permission error. Please inform the user about this issue and provide the permission grant URL for the admin to authorize. Permission grant URL: ${grantUrl}]`;
  const permBody = dc.core.channel.reply.formatAgentEnvelope({
    channel: 'Feishu',
    from: dc.envelopeFrom,
    timestamp: new Date(),
    envelope: dc.envelopeOptions,
    body: permissionNotifyBody,
  });
  const permCtx = (0, dispatch_builders_1.buildInboundPayload)(dc, {
    body: permBody,
    bodyForAgent: permissionNotifyBody,
    rawBody: permissionNotifyBody,
    commandBody: permissionNotifyBody,
    senderName: 'system',
    senderId: 'system',
    messageSid: `${dc.ctx.messageId}:permission-error`,
    wasMentioned: false,
  });
  const {
    dispatcher: permDispatcher,
    replyOptions: permReplyOptions,
    markDispatchIdle: markPermIdle,
    markFullyComplete: markPermComplete,
  } = (0, reply_dispatcher_1.createFeishuReplyDispatcher)({
    cfg: dc.accountScopedCfg,
    agentId: dc.route.agentId,
    chatId: dc.ctx.chatId,
    sessionKey: dc.threadSessionKey ?? dc.route.sessionKey,
    replyToMessageId: replyToMessageId ?? dc.ctx.messageId,
    accountId: dc.account.accountId,
    chatType: dc.ctx.chatType,
    replyInThread: dc.isThread,
    feedbackEligible: false,
    toolUseDisplay: {
      mode: 'off',
      showToolUse: false,
      showToolResultDetails: false,
      showFullPaths: false,
    },
  });
  await dc.core.channel.reply.withReplyDispatcher({
    dispatcher: permDispatcher,
    run: async () => {
      try {
        dc.log(`feishu[${dc.account.accountId}]: dispatching permission error notification to agent`);
        await dc.core.channel.reply.dispatchReplyFromConfig({
          ctx: permCtx,
          cfg: dc.accountScopedCfg,
          dispatcher: permDispatcher,
          replyOptions: permReplyOptions,
        });
        await permDispatcher.waitForIdle();
        markPermComplete();
      } finally {
        await permDispatcher.waitForIdle();
        await markPermIdle();
      }
    },
  });
}
// ---------------------------------------------------------------------------
// System command dispatch
// ---------------------------------------------------------------------------
async function acknowledgeSteerWithReaction(dc: any, replyToMessageId: any) {
  if ((0, comment_target_1.isCommentTarget)(dc.ctx?.chatId) || (0, synthetic_target_1.isSyntheticTarget)(dc.ctx?.chatId)) {
    return;
  }
  const targetMessageId =
    (0, feishu_message_id_1.sanitizeFeishuMessageId)(dc.ctx?.messageId) ??
    (0, feishu_message_id_1.sanitizeFeishuMessageId)(replyToMessageId);
  if (!targetMessageId) {
    return;
  }
  try {
    await (0, message_unavailable_1.runWithMessageUnavailableGuard)({
      messageId: targetMessageId,
      operation: `im.messageReaction.create(steer-ack:${STEER_ACK_EMOJI_TYPE})`,
      fn: () =>
        (0, reactions_1.addReactionFeishu)({
          cfg: dc.accountScopedCfg,
          messageId: targetMessageId,
          emojiType: STEER_ACK_EMOJI_TYPE,
          accountId: dc.account.accountId,
        }),
    });
    dc.log(`feishu[${dc.account.accountId}]: added steer ack reaction (${STEER_ACK_EMOJI_TYPE}) on ${targetMessageId}`);
    log.info(`added steer ack reaction (${STEER_ACK_EMOJI_TYPE}) on ${targetMessageId}`);
  } catch (err: any) {
    if ((0, message_unavailable_1.isMessageUnavailableError)(err)) {
      log.debug(`skip steer ack reaction for unavailable message`, { messageId: targetMessageId });
      return;
    }
    log.warn(`failed to add steer ack reaction (${STEER_ACK_EMOJI_TYPE}) on ${targetMessageId}: ${String(err)}`);
    dc.log(
      `feishu[${dc.account.accountId}]: failed to add steer ack reaction (${STEER_ACK_EMOJI_TYPE}) on ${targetMessageId}: ${String(err)}`,
    );
  }
}

async function notifySteerDeferredAsFollowup(dc: any, replyToMessageId: any) {
  if ((0, comment_target_1.isCommentTarget)(dc.ctx?.chatId) || (0, synthetic_target_1.isSyntheticTarget)(dc.ctx?.chatId)) {
    return;
  }
  const baseKey =
    dc.account?.accountId && dc.ctx?.chatId
      ? (0, chat_queue_1.buildQueueKey)(dc.account.accountId, dc.ctx.chatId, dc.ctx.threadId)
      : undefined;
  const activeDispatcher = baseKey ? (0, chat_queue_1.getActiveDispatcher)(baseKey) : undefined;
  const activeRequesterId = activeDispatcher?.requesterId;
  const isCrossUser =
    Boolean(activeRequesterId) &&
    Boolean(dc.ctx?.senderId) &&
    activeRequesterId !== dc.ctx.senderId;
  const noticeText = isCrossUser
    ? '已收到你的 `/steer`，但当前进行中的任务由其他成员发起（受 OpenClaw 多人权限隔离限制无法中途插入），已自动排到本轮完成后立即执行。'
    : '已收到你的 `/steer`，当前轮次暂不可中途插入（可能已进入收尾阶段），已自动排到本轮完成后立即执行。';
  try {
    await (0, send_1.sendMessageFeishu)({
      cfg: dc.accountScopedCfg,
      to: dc.ctx.chatId,
      text: noticeText,
      replyToMessageId: replyToMessageId ?? dc.ctx.messageId,
      accountId: dc.account.accountId,
      replyInThread: dc.isThread,
    });
    dc.log(
      `feishu[${dc.account.accountId}]: sent steer-followup notice (crossUser=${isCrossUser})`,
    );
  } catch (err: any) {
    if ((0, message_unavailable_1.isMessageUnavailableError)(err)) {
      return;
    }
    log.warn(`failed to send steer-followup notice: ${String(err)}`);
  }
}
/**
 * Dispatch a system command (/help, /reset, etc.) via plain-text delivery.
 * No streaming card, no "Processing..." state.
 */
async function dispatchSystemCommand(dc: any, ctxPayload: any, replyToMessageId: any) {
  let delivered = false;
  const suppressToolDetails = isLifecycleSessionCommand(dc.ctx.content);
  dc.log(`feishu[${dc.account.accountId}]: detected system command, using plain-text dispatch`);
  log.info('system command detected, plain-text dispatch');
  const dispatchResult = await dc.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: ctxPayload,
    cfg: dc.accountScopedCfg,
    dispatcherOptions: {
      deliver: async (payload: any, info: any) => {
        if (suppressToolDetails && info.kind === 'tool') {
          return;
        }
        const text = payload.text?.trim() ?? '';
        if (!text || text.toUpperCase() === 'NO_REPLY') return;
        await (0, send_1.sendMessageFeishu)({
          cfg: dc.accountScopedCfg,
          to: dc.ctx.chatId,
          text,
          replyToMessageId: replyToMessageId ?? dc.ctx.messageId,
          accountId: dc.account.accountId,
          replyInThread: dc.isThread,
        });
        delivered = true;
      },
      onSkip: (_payload: any, info: any) => {
        if (info.reason !== 'silent') {
          dc.log(`feishu[${dc.account.accountId}]: command reply skipped (reason=${info.reason})`);
        }
      },
      onError: (err: any, info: any) => {
        dc.error(`feishu[${dc.account.accountId}]: command ${info.kind} reply failed: ${String(err)}`);
      },
    },
    replyOptions: {},
  });
  const deferredToActiveRun = dispatchResult?.deferredToActiveRun;
  if (!delivered && (0, abort_detect_1.isExplicitSteerWithBody)(dc.ctx.content ?? '')) {
    if (deferredToActiveRun === 'steer') {
      await acknowledgeSteerWithReaction(dc, replyToMessageId);
    } else if (deferredToActiveRun === 'followup') {
      await notifySteerDeferredAsFollowup(dc, replyToMessageId);
    }
  }
  const deferredSuffix = deferredToActiveRun ? `, deferredToActiveRun=${deferredToActiveRun}` : '';
  dc.log(`feishu[${dc.account.accountId}]: system command dispatched (delivered=${delivered}${deferredSuffix})`);
  log.info(
    `system command dispatched (delivered=${delivered}${deferredSuffix}, elapsed=${(0, lark_ticket_1.ticketElapsed)()}ms)`,
  );
}
function isLifecycleSessionCommand(text: any) {
  if (!text) return false;
  const match = text.trim().match(/^\/([^\s@:]+)/);
  if (!match) return false;
  const command = match[1]?.toLowerCase();
  return command === 'new' || command === 'reset' || command === 'steer' || command === 'tell';
}

export { dispatchPermissionNotification, dispatchSystemCommand };
