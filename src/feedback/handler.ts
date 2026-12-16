// @ts-nocheck
import * as card_action_operator_1 from '../core/card-action-operator.js';
import * as lark_logger_1 from '../core/lark-logger.js';
import * as card_1 from './card.js';
import * as card_refresh_1 from './card-refresh.js';
import * as store_1 from './store.js';
import * as portal_entry_1 from './portal-entry.js';
import * as portal_actions_1 from './portal-actions.js';
/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Feishu callback/reaction adapters for answer feedback.
 */
const log = (0, lark_logger_1.larkLogger)('feedback/handler');
function callbackContext(data) {
    const event = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    const operator = event.operator && typeof event.operator === 'object'
        ? event.operator
        : {};
    const openId = typeof operator.open_id === 'string' && operator.open_id
        ? operator.open_id
        : undefined;
    return {
        actorId: (0, card_action_operator_1.resolveCardCallbackOperatorId)(event.operator),
        actorIdType: openId ? 'open_id' : 'user_id',
        actorName: typeof operator.name === 'string' && operator.name.trim()
            ? operator.name.trim()
            : undefined,
        answerMessageId: event.open_message_id ?? event.context?.open_message_id,
        chatId: event.open_chat_id ?? event.context?.open_chat_id,
        providerEventId: event.event_id ?? event.header?.event_id,
        occurredAt: event.action_time,
    };
}
/**
 * Persist one explicit card selection and return a fast Feishu toast.
 * `undefined` means the callback belongs to another card feature.
 */
function handleFeedbackCardAction(data, cfg, accountId) {
    const entry=portal_entry_1.handlePortalEntryAction(data,cfg,accountId,callbackContext(data),log);
    if(entry!==undefined)return entry;
    const selection = portal_actions_1.parsePortalCardAction(data,{allowCatalogCodes:true}) || (0, card_1.parseFeedbackCardAction)(data);
    if (!selection)
        return undefined;
    const settings = (0, store_1.resolveFeedbackConfig)(cfg, accountId);
    if (!settings?.enabled) {
        return { toast: { type: 'info', content: '反馈收集当前未启用' } };
    }
    if (selection.version >= 2 && !settings.portal?.enabled)
        return { toast: { type: 'info', content: '详细反馈当前未启用' } };
    const context = callbackContext(data);
    if (!context.actorId || !context.answerMessageId) {
        return { toast: { type: 'error', content: '无法确认反馈身份或回答，请稍后重试' } };
    }
    if (settings.portal?.enabled)
        return portal_actions_1.handlePortalCardAction(data, cfg, accountId, settings, context, selection, card_refresh_1.scheduleFeedbackCardRefresh);
    try {
        const result = (0, store_1.recordFeedbackSelection)({
            cfg,
            feedbackConfig: settings,
            accountId,
            turnId: selection.turnId,
            messageId: context.answerMessageId,
            chatId: context.chatId,
            actorOpenId: context.actorId,
            actorIdType: context.actorIdType,
            source: 'card',
            signal: selection.signal,
            reason: selection.reason,
            allowUnspecifiedReason: selection.version === 2,
            providerEventId: context.providerEventId,
            occurredAtMs: context.occurredAt,
        });
        if (!result?.accepted) {
            return { toast: { type: 'warning', content: '这条回答已失效或不属于当前会话' } };
        }
        (0, card_refresh_1.scheduleFeedbackCardRefresh)({
            cfg,
            accountId,
            turnId: result.turnId ?? selection.turnId,
            messageId: context.answerMessageId,
            chatId: context.chatId,
            actorId: context.actorId,
            actorIdType: context.actorIdType,
            actorName: context.actorName,
            occurredAtMs: context.occurredAt,
        });
        const signalLabel = selection.signal === 'helpful'
            ? '有帮助'
            : selection.signal === 'resolved'
                ? '已解决'
                : '需改进';
        return {
            toast: {
                type: 'success',
                content: result.duplicate
                    ? `已记录「${signalLabel}」`
                    : `感谢反馈，已记录「${signalLabel}」`,
            },
        };
    }
    catch (err) {
        if (err?.code === 'turn_not_found' || err?.code === 'turn_context_mismatch') {
            return { toast: { type: 'warning', content: '这条回答已失效或不属于当前会话' } };
        }
        log.warn('feedback card callback persistence failed', {
            turnId: selection.turnId,
            accountId,
            error: String(err),
        });
        return { toast: { type: 'error', content: '反馈记录失败，请稍后重试' } };
    }
}
const FEEDBACK_SUPPRESSED_REACTION_EMOJIS = Object.freeze(new Set([
    // Canonical feedback signals (mirrors DEFAULT_REACTION_MAP)
    'THUMBSUP',
    'THUMBSDOWN',
    'DONE',
    // Common Feishu acknowledgment / praise / approval reactions that express
    // passive sentiment rather than a follow-up prompt for the AI model.
    'OK',
    'APPLAUSE',
    'CLAP',
    'JIAYI',
    'HEART',
    'FINGERHEART',
    'MUSCLE',
    'SALUTE',
    'SMILE',
    'ROSE',
    'CHECKMARK',
    'LGTM',
    'GET',
    'YES',
    'THANKS',
    'THANKYOU',
    'PRAISE',
    'AWESOME',
    'SIXSIXSIX',
    'PARTY',
    'TROPHY',
    'FIRE',
    'STAR',
    '100',
    'BEER',
    'CHEERS',
]));
function isFeedbackOwnedReactionEmoji(emojiType, signalMap) {
    const normalized = typeof emojiType === 'string' ? emojiType.trim().toUpperCase() : '';
    if (!normalized)
        return false;
    if (signalMap && typeof signalMap === 'object' && Object.prototype.hasOwnProperty.call(signalMap, normalized)) {
        return true;
    }
    return FEEDBACK_SUPPRESSED_REACTION_EMOJIS.has(normalized);
}
function isFeedbackOwnedReaction(cfg, accountId, emojiType) {
    const settings = (0, store_1.resolveFeedbackConfig)(cfg, accountId);
    if (!settings?.enabled)
        return false;
    return isFeedbackOwnedReactionEmoji(emojiType, settings.reactions?.signalMap);
}
/**
 * Phase-two native reactions are opt-in supplementary signals. A handled
 * reaction is consumed here so it does not create a synthetic agent turn.
 *
 * When footer feedback is enabled (`feedback.enabled === true`), thumbs-up and
 * related feedback/acknowledgment reactions are also flagged `feedbackOwned: true`
 * so callers suppress synthetic AI turns even on unregistered or legacy cards.
 */
function handleFeedbackReaction(event, cfg, accountId, action = 'created') {
    const settings = (0, store_1.resolveFeedbackConfig)(cfg, accountId);
    const feedbackEnabled = settings?.enabled === true;
    const feedbackOwned = feedbackEnabled &&
        isFeedbackOwnedReactionEmoji(event?.reaction_type?.emoji_type, settings?.reactions?.signalMap);
    if (event?.operator_type === 'app') {
        return {
            handled: false,
            accepted: false,
            recorded: false,
            reason: 'app_operator',
            feedbackEnabled,
            feedbackOwned: false,
        };
    }
    try {
        const reactionEventId = event?.event_id ??
            event?.header?.event_id ??
            (event?.reaction_id && event?.action_time
                ? `${event.reaction_id}:${event.action_time}`
                : event?.reaction_id);
        const result = (0, store_1.tryRecordReactionFeedback)({
            cfg,
            accountId,
            messageId: event?.message_id,
            actorOpenId: event?.user_id?.open_id || event?.user_id?.user_id,
            actorIdType: event?.user_id?.open_id ? 'open_id' : 'user_id',
            emojiType: event?.reaction_type?.emoji_type,
            action,
            occurredAtMs: event?.action_time,
            providerEventId: reactionEventId,
        });
        const accepted = result?.recorded === true || result?.duplicate === true;
        if (accepted && result?.turnId && event?.message_id) {
            const actorOpenId = event?.user_id?.open_id;
            (0, card_refresh_1.scheduleFeedbackCardRefresh)({
                cfg,
                accountId,
                turnId: result.turnId,
                messageId: event.message_id,
                actorId: actorOpenId || event?.user_id?.user_id,
                actorIdType: actorOpenId ? 'open_id' : 'user_id',
                occurredAtMs: event?.action_time,
            });
        }
        return {
            handled: accepted,
            accepted,
            feedbackEnabled,
            feedbackOwned,
            ...result,
        };
    }
    catch (err) {
        log.warn('native reaction feedback persistence failed', {
            accountId,
            error: String(err),
        });
        return { handled: false, accepted: false, feedbackEnabled, feedbackOwned };
    }
}

export {
  FEEDBACK_SUPPRESSED_REACTION_EMOJIS,
  handleFeedbackCardAction,
  handleFeedbackReaction,
  isFeedbackOwnedReaction,
  isFeedbackOwnedReactionEmoji,
};
