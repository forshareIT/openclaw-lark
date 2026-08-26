/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Reply dispatcher factory for the Lark/Feishu channel plugin.
 *
 * Thin factory function that:
 * 1. Resolves account, reply mode, and typing indicator config
 * 2. In streaming mode, delegates to StreamingCardController
 * 3. In static mode, delivers via sendMessageFeishu / sendMarkdownCardFeishu
 * 4. Assembles and returns FeishuReplyDispatcherResult
 */
import * as node_crypto_1 from 'node:crypto';
import * as channel_runtime_1 from 'openclaw/plugin-sdk/channel-runtime';
import * as channel_feedback_1 from 'openclaw/plugin-sdk/channel-feedback';
import * as accounts_1 from '../core/accounts.js';
import * as footer_config_1 from '../core/footer-config.js';
import * as lark_client_1 from '../core/lark-client.js';
import * as lark_logger_1 from '../core/lark-logger.js';
import * as deliver_1 from '../messaging/outbound/deliver.js';
import * as send_1 from '../messaging/outbound/send.js';
import * as typing_1 from '../messaging/outbound/typing.js';
import * as feedback_store_1 from '../feedback/store.js';
import * as builder_1 from './builder.js';
import * as card_error_1 from './card-error.js';
import * as reply_mode_1 from './reply-mode.js';
import * as streaming_card_controller_1 from './streaming-card-controller.js';
import type { CreateFeishuReplyDispatcherParams, FeishuReplyDispatcherResult } from './reply-dispatcher-types.js';
import * as unavailable_guard_1 from './unavailable-guard.js';
const log = (0, lark_logger_1.larkLogger)('card/reply-dispatcher');
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
function createFeishuReplyDispatcher(params: CreateFeishuReplyDispatcherParams): FeishuReplyDispatcherResult {
  const core = lark_client_1.LarkClient.runtime;
  const { cfg, agentId, chatId, sessionKey, replyToMessageId, accountId, replyInThread, threadId } = params;
  // Resolve account so we can read per-account config (e.g. replyMode)
  const account = (0, accounts_1.getLarkAccount)(cfg, accountId);
  const feishuCfg = account.config;
  const prefixContext = (0, channel_runtime_1.createReplyPrefixContext)({ cfg, agentId });
  // ---- Reply mode resolution ----
  const chatType = params.chatType;
  const effectiveReplyMode = (0, reply_mode_1.resolveReplyMode)({ feishuCfg, chatType });
  const replyMode = (0, reply_mode_1.expandAutoMode)({
    mode: effectiveReplyMode,
    streaming: feishuCfg?.streaming,
    chatType,
  });
  const useStreamingCards = replyMode === 'streaming';
  // ---- Block streaming for static mode ----
  const enableBlockStreaming = feishuCfg?.blockStreaming === true && !useStreamingCards;
  const { toolUseDisplay } = params;
  const configuredProgressDisplay = feishuCfg?.progressDisplay ?? cfg.channels?.feishu?.progressDisplay;
  const progressDisplay = ['off', 'live', 'live-and-collapsed'].includes(configuredProgressDisplay)
    ? configuredProgressDisplay
    : 'live';
  const resolvedFooter = (0, footer_config_1.resolveFooterConfig)(feishuCfg?.footer);
  const feedbackCfg = (0, feedback_store_1.resolveFeedbackConfig)(cfg, account.accountId);
  const feedbackEnabled = feedbackCfg.enabled && useStreamingCards && params.feedbackEligible !== false;
  const feedback = feedbackEnabled
    ? {
        turnId: (0, node_crypto_1.randomUUID)(),
        accountId: account.accountId,
        agentId,
        sessionKey,
        chatId,
        chatType,
        threadId,
        sourceMessageId: params.sourceMessageId ?? replyToMessageId,
        sourceText: params.sourceText,
        requesterId: params.requesterId,
        eligibleSkills: resolveEligibleSkills(cfg, agentId, params.skillFilter),
        config: feedbackCfg,
        startedAt: Date.now(),
      }
    : undefined;
  log.info('reply mode resolved', {
    effectiveReplyMode,
    replyMode,
    chatType,
    progressDisplay,
  });
  log.info('footer config resolved', {
    accountId: account.accountId,
    sessionKey,
    chatType,
    useStreamingCards,
    rawFooter: feishuCfg?.footer ?? null,
    resolvedFooter,
  });
  // ---- Chunk & render settings (static mode only) ----
  const textChunkLimit = core.channel.text.resolveTextChunkLimit(cfg, 'feishu', accountId, { fallbackLimit: 4000 });
  const chunkMode = core.channel.text.resolveChunkMode(cfg, 'feishu');
  // ---- Streaming card controller (instantiated only when needed) ----
  const controller = useStreamingCards
    ? new streaming_card_controller_1.StreamingCardController({
        cfg,
        agentId,
        sessionKey,
        accountId,
        chatId,
        replyToMessageId,
        replyInThread,
        toolUseDisplay,
        progressDisplay,
        resolvedFooter,
        feedback,
      })
    : null;
  // ---- Static mode unavailable guard ----
  // In streaming mode the controller owns its own guard; in static mode
  // we still need unavailable-message detection for typing and deliver.
  let staticAborted = false;
  const staticGuard = controller
    ? null
    : new unavailable_guard_1.UnavailableGuard({
        replyToMessageId,
        getCardMessageId: () => null,
        onTerminate: () => {
          staticAborted = true;
        },
      });
  const shouldSkip = (source: any) => {
    if (staticAborted || controller?.isDeliverySuppressed) return true;
    if (controller) return controller.shouldSkipForUnavailable(source);
    return staticGuard?.shouldSkip(source) ?? false;
  };
  const isTerminated = () => {
    if (controller) return controller.isTerminated;
    return staticGuard?.isTerminated ?? false;
  };
  // ---- Typing indicator (reaction-based) ----
  let typingState: any = null;
  let typingStopped = false;
  const typingCallbacks = (0, channel_runtime_1.createTypingCallbacks)({
    keepaliveIntervalMs: 0,
    start: async () => {
      if (shouldSkip('typing.start.precheck')) return;
      if (!replyToMessageId || typingStopped || params.skipTyping) return;
      if (typingState?.reactionId) return;
      typingState = await (0, typing_1.addTypingIndicator)({
        cfg,
        messageId: replyToMessageId,
        accountId,
      });
      if (shouldSkip('typing.start.postcheck')) return;
      if (typingStopped && typingState) {
        await (0, typing_1.removeTypingIndicator)({ cfg, state: typingState, accountId });
        typingState = null;
        log.info('removed typing indicator (raced with stop)');
        return;
      }
      log.info('added typing indicator reaction');
    },
    stop: async () => {
      typingStopped = true;
      if (!typingState) return;
      await (0, typing_1.removeTypingIndicator)({ cfg, state: typingState, accountId });
      typingState = null;
      log.info('removed typing indicator reaction');
    },
    onStartError: (err: any) => {
      (0, channel_feedback_1.logTypingFailure)({
        log: (message: any) => log.warn(message),
        channel: 'feishu',
        action: 'start',
        error: err,
      });
    },
    onStopError: (err: any) => {
      (0, channel_feedback_1.logTypingFailure)({
        log: (message: any) => log.warn(message),
        channel: 'feishu',
        action: 'stop',
        error: err,
      });
    },
  });
  // ---- dispatchFullyComplete flag (static mode) ----
  let dispatchFullyComplete = false;
  // ---- Build dispatcher ----
  const { dispatcher, replyOptions, markDispatchIdle } = core.channel.reply.createReplyDispatcherWithTyping({
    responsePrefix: prefixContext.responsePrefix,
    responsePrefixContextProvider: prefixContext.responsePrefixContextProvider,
    humanDelay: core.channel.reply.resolveHumanDelayConfig(cfg, agentId),
    onReplyStart: async () => {
      if (shouldSkip('onReplyStart')) return;
      await typingCallbacks.onReplyStart?.();
    },
    deliver: async (payload: any, meta: any) => {
      log.debug('deliver called', {
        textPreview: payload.text?.slice(0, 100),
        kind: meta?.kind,
      });
      if (shouldSkip('deliver.entry')) return;
      // ---- Abort guard ----
      // Only check aborted (not isTerminalPhase) so that
      // creation_failed can still fallthrough to static delivery.
      if (staticAborted || controller?.isTerminated || controller?.isAborted) {
        log.debug('deliver: skipped (aborted)');
        return;
      }
      // ---- Post-dispatch guard ----
      if (dispatchFullyComplete) {
        log.debug('deliver: skipped (dispatch already complete)');
        return;
      }
      // 提取文本和媒体 URL
      const text = getVisiblePayloadText(payload);
      const reasoningText = payload.isReasoning === true ? (payload.text ?? '') : '';
      const payloadMediaUrls = payload.mediaUrls?.length
        ? payload.mediaUrls
        : payload.mediaUrl
          ? [payload.mediaUrl]
          : [];
      // Reasoning payloads are not safe to render as user-visible text:
      // upstream currently does not distinguish a publishable summary
      // from raw model reasoning. User-facing progress is carried by
      // normal assistant commentary and the bounded tool-use panel.
      if (payload.isReasoning === true) {
        log.debug('deliver: suppressed reasoning payload');
        return;
      }
      if (!text.trim() && !reasoningText.trim() && payloadMediaUrls.length === 0) {
        log.debug('deliver: empty text and no media, skipping');
        return;
      }
      // Tool payloads belong to the single streaming card. If a future
      // config drift or card fallback puts this dispatcher in static
      // mode, suppress them instead of emitting one Feishu message per
      // tool event.
      if (meta?.kind === 'tool' && shouldRouteToolPayloadToCard(payload, toolUseDisplay.showToolUse)) {
        if (controller) {
          await controller.onToolPayload(payload);
        } else {
          log.debug('deliver: suppressed tool payload in static mode');
        }
        return;
      }
      // ---- Streaming card mode ----
      if (controller) {
        const controllerText = reasoningText.trim() ? reasoningText : text;
        if (controllerText.trim()) {
          await controller.ensureCardCreated();
          if (controller.isTerminated) return;
          if (controller.cardMessageId) {
            if (payload.isReasoning === true) {
              await controller.onReasoningStream({ ...payload, text: controllerText });
              return;
            }
            await controller.onDeliver({ ...payload, text: controllerText }, meta?.kind);
            return;
          }
          // Card creation failed — fall through to static delivery
          log.warn('deliver: card creation failed, falling back to static delivery');
        }
      }
      // ---- Static text delivery ----
      if (text.trim()) {
        if ((0, reply_mode_1.shouldUseCard)(text)) {
          const chunks = core.channel.text.chunkTextWithMode(text, textChunkLimit, chunkMode);
          log.info('deliver: sending card chunks', {
            count: chunks.length,
            chatId,
          });
          // Runtime fallback: shouldUseCard() 通过但 API 仍拒绝（表格数超限）
          let cardTableLimitHit = false;
          for (const chunk of chunks) {
            if (cardTableLimitHit) {
              // 已触发降级，后续 chunk 直接走纯文本
              try {
                await (0, send_1.sendMessageFeishu)({
                  cfg,
                  to: chatId,
                  text: chunk,
                  replyToMessageId,
                  replyInThread,
                  accountId,
                  threadId,
                });
              } catch (fallbackErr: any) {
                if (staticGuard?.terminate('deliver.textFallback', fallbackErr)) return;
                throw fallbackErr;
              }
              continue;
            }
            try {
              await (0, send_1.sendMarkdownCardFeishu)({
                cfg,
                to: chatId,
                text: chunk,
                replyToMessageId,
                replyInThread,
                accountId,
              });
            } catch (err: any) {
              if (staticGuard?.terminate('deliver.cardChunk', err)) return;
              // 卡片表格数超出飞书限制 — 降级为纯文本
              if ((0, card_error_1.isCardTableLimitError)(err)) {
                log.warn('card table limit exceeded (230099/11310), falling back to text', { chatId });
                cardTableLimitHit = true;
                try {
                  await (0, send_1.sendMessageFeishu)({
                    cfg,
                    to: chatId,
                    text: chunk,
                    replyToMessageId,
                    replyInThread,
                    accountId,
                    threadId,
                  });
                } catch (fallbackErr: any) {
                  if (staticGuard?.terminate('deliver.textFallback', fallbackErr)) return;
                  throw fallbackErr;
                }
                continue;
              }
              throw err;
            }
          }
        } else {
          const chunks = core.channel.text.chunkTextWithMode(text, textChunkLimit, chunkMode);
          log.info('deliver: sending text chunks', {
            count: chunks.length,
            chatId,
          });
          for (const chunk of chunks) {
            try {
              await (0, send_1.sendMessageFeishu)({
                cfg,
                to: chatId,
                text: chunk,
                replyToMessageId,
                replyInThread,
                accountId,
                threadId,
              });
            } catch (err: any) {
              if (staticGuard?.terminate('deliver.textChunk', err)) return;
              throw err;
            }
          }
        }
      }
      // ---- Static media delivery ----
      for (const mediaUrl of payloadMediaUrls) {
        if (!mediaUrl?.trim()) continue;
        try {
          log.info('deliver: sending media via static path', {
            mediaUrl: mediaUrl.slice(0, 80),
          });
          await (0, deliver_1.sendMediaLark)({
            cfg,
            to: chatId,
            mediaUrl,
            accountId,
            replyToMessageId,
            replyInThread,
          });
        } catch (mediaErr: any) {
          if (staticGuard?.terminate('deliver.media', mediaErr)) return;
          log.error('deliver: static media send failed', {
            error: String(mediaErr),
          });
        }
      }
    },
    onError: async (err: any, info: any) => {
      if (controller) {
        if (controller.terminateIfUnavailable('onError', err)) {
          typingCallbacks.onIdle?.();
          return;
        }
        await controller.onError(err, info);
        typingCallbacks.onIdle?.();
        return;
      }
      // Static mode error handling
      if (staticGuard?.terminate('onError', err)) {
        typingCallbacks.onIdle?.();
        return;
      }
      log.error(`${info.kind} reply failed`, { error: String(err) });
      typingCallbacks.onIdle?.();
    },
    onIdle: async () => {
      if (isTerminated() || shouldSkip('onIdle')) {
        typingCallbacks.onIdle?.();
        return;
      }
      if (!dispatchFullyComplete) {
        typingCallbacks.onIdle?.();
        return;
      }
      if (controller) {
        await controller.onIdle();
      }
      typingCallbacks.onIdle?.();
    },
    onCleanup: async () => {
      typingCallbacks.onCleanup?.();
    },
  });
  // ---- Abort card (delegates to controller or no-op for static) ----
  const abortCard = controller ? () => controller.abortCard() : async () => {};
  const suppressDelivery = (reason: any = 'source_message_recalled') => {
    staticAborted = true;
    dispatchFullyComplete = true;
    controller?.suppressDelivery(reason);
    void typingCallbacks.onIdle?.();
  };
  return {
    dispatcher,
    replyOptions: {
      ...replyOptions,
      ...(controller
        ? {
            shouldEmitToolResult: () => false,
            shouldEmitToolOutput: () => false,
          }
        : {}),
      onModelSelected: (ctx: any) => {
        prefixContext.onModelSelected(ctx);
      },
      disableBlockStreaming: !enableBlockStreaming,
      ...(controller
        ? {
            // Deliberately consume raw reasoning without rendering it.
            // The upstream payload has no trustworthy summary/raw
            // classification, so only explicit assistant commentary
            // is eligible for user-visible progress.
            onReasoningStream: async () => {},
            commentaryProgressEnabled: progressDisplay !== 'off',
            onItemEvent: (payload: any) => controller.onProgressItem(payload),
            onPartialReply: (payload: any) => controller.onPartialReply(payload),
            onToolStart: (payload: any) => controller.onToolStart(payload),
            onCommandOutput: (payload: any) => controller.onCommandOutput(payload),
            onPatchSummary: (payload: any) => controller.onPatchSummary(payload),
          }
        : {}),
    },
    markDispatchIdle,
    markFullyComplete: () => {
      dispatchFullyComplete = true;
      controller?.markFullyComplete();
    },
    abortCard,
    suppressDelivery,
  };
}
function resolveEligibleSkills(cfg: any, agentId: any, skillFilter: any) {
  const configured = cfg?.agents?.list?.find((item: any) => item?.id === agentId)?.skills;
  const values =
    Array.isArray(skillFilter) && skillFilter.length > 0 ? skillFilter : Array.isArray(configured) ? configured : [];
  return [
    ...new Set(
      values
        .filter((value: any) => typeof value === 'string')
        .map((value: any) => value.trim())
        .filter(Boolean),
    ),
  ].slice(0, 128);
}
function getVisiblePayloadText(payload: any) {
  if (payload.isReasoning === true) return '';
  const rawText = payload.text ?? '';
  if (!rawText) return '';
  const split = (0, builder_1.splitReasoningText)(rawText);
  if (split.answerText != null) {
    return split.answerText;
  }
  return (0, builder_1.stripReasoningTags)(rawText);
}
function shouldRouteToolPayloadToCard(payload: any, showToolUse: any) {
  if (!showToolUse) return false;
  if (!getVisiblePayloadText(payload).trim()) return false;
  if (payload.interactive) return false;
  if (payload.btw) return false;
  if (payload.audioAsVoice) return false;
  if (payload.mediaUrl || (payload.mediaUrls?.length ?? 0) > 0) return false;
  const execApproval =
    payload.channelData && typeof payload.channelData === 'object' && !Array.isArray(payload.channelData)
      ? payload.channelData.execApproval
      : undefined;
  if (execApproval && typeof execApproval === 'object' && !Array.isArray(execApproval)) {
    return false;
  }
  return true;
}

export { createFeishuReplyDispatcher };
