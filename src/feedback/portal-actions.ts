// @ts-nocheck
import * as __m4 from './store.js';
import * as __m5 from './portal-callback-context.js';
import { createHash, randomUUID } from 'node:crypto';
import { PortalStore, PortalError, REASONS } from './portal-store.js';
import { TURN_ID } from './portal-settings.js';

function parsePortalCardAction(event, {allowCatalogCodes=false} = {}) {
    const action = event?.action;
    if (!action || typeof action !== 'object') return null;
    const names = [action.name, action.form_name];
    for (const name of names) {
        if (typeof name === 'string' && name.startsWith('openclaw_feedback_custom_cancel|')) {
            const [turnId,entry,...extra] = name.slice('openclaw_feedback_custom_cancel|'.length).split('|');
            if(extra.length)return {invalid:true,version:3};
            return TURN_ID.test(turnId) ? { turnId, entry, closeCustom: true, version: 3 } : { invalid: true, version: 3 };
        }
    }
    for (const name of names) {
        if (typeof name !== 'string' || !name.startsWith('openclaw_feedback_custom_submit|')) continue;
        const [turnId,entry,...extra] = name.slice('openclaw_feedback_custom_submit|'.length).split('|');
        if(extra.length)return {invalid:true,version:3};
        const value = action.form_value?.custom_reason;
        if (!TURN_ID.test(turnId) || typeof value !== 'string' || !value.trim() || value.length > 60 || /[\u0000-\u001f\u007f]/.test(value))
            return { invalid: true, version: 3 };
        return { turnId, entry, signal: 'needs_improvement', customReason: value.trim(), version: 3 };
    }
    for (let value of [action.option, action.value]) {
        if (typeof value === 'string') {
            try { value = JSON.parse(value); } catch { continue; }
        }
        if (!value || !['openclaw_feedback_v3', 'openclaw_feedback_custom'].includes(value.action)) continue;
        if (!TURN_ID.test(value.turn_id ?? '')) return { invalid: true, version: 3 };
        if (value.action === 'openclaw_feedback_custom') return { turnId: value.turn_id, entry:value.entry, openCustom: true, version: 3 };
        if (value.signal !== 'needs_improvement' ||
            !((allowCatalogCodes ? /^[a-z][a-z0-9_]{0,63}$/.test(value.reason ?? '') : Object.hasOwn(REASONS,value.reason ?? '')) || typeof value.custom_reason === 'string' &&
                value.custom_reason.trim() && value.custom_reason.length <= 60 && !/[\u0000-\u001f\u007f]/.test(value.custom_reason)))
            return { invalid: true, version: 3 };
        return { turnId: value.turn_id, entry:value.entry, signal: value.signal, reason: value.reason,
            customReason: value.custom_reason?.trim(), version: 3 };
    }
    return null;
}

function handlePortalCardAction(data, cfg, accountId, settings, context, selection, refresh) {
    if (selection.invalid) return { toast: { type: 'warning', content: '请填写 1–60 字的有效原因' } };
    try {
        const store = __m4.getFeedbackStore({ cfg, feedbackConfig: settings, accountId });
        if (!store) throw new PortalError('feedback_disabled');
        const observedMessageId=context.answerMessageId;
        const bridge=__m5;
        const resolved=bridge.resolveCardContext(store,settings,accountId,selection.turnId,context,selection.entry||bridge.entryToken(data));
        context=resolved.context;
        const params = { turnId: selection.turnId, accountId, messageId: context.answerMessageId,
            chatId: context.chatId, actorOpenId: context.actorId, actorIdType: context.actorIdType };
        store._requireTurnContext(params, true);
        const details = new PortalStore(store, { identityDisplayForAccount: () => settings.identity.display, reasonCatalog: settings.reasonCatalog });
        let result;
        if (!selection.openCustom && !selection.closeCustom) {
            const eventKey = context.providerEventId || data.token || randomUUID();
            params.idempotencyKey = createHash('sha256').update('native:' + accountId + ':' + observedMessageId + ':' + eventKey).digest('hex');
            result = details.recordCardSelection(params, selection);
        }
        refresh?.({ cfg, accountId, turnId: selection.turnId,
            messageId: context.answerMessageId, chatId: context.chatId, actorId: context.actorId,
            actorIdType: context.actorIdType, actorName: context.actorName,
            occurredAtMs: context.occurredAt, customReasonOpen: Boolean(selection.openCustom) });
        const label = selection.customReason || details.catalog.labels()[selection.reason] ||
            ({ helpful: '有帮助', resolved: '已解决', needs_improvement: '需改进' })[selection.signal];
        return { toast: { type: selection.openCustom || selection.closeCustom ? 'info' : 'success', content: selection.closeCustom ? '已取消，原有反馈未变' : selection.openCustom ?
            '请在卡片下方填写原因并保存' : result.duplicate ? '该反馈已保存' : '已保存：' + label } };
    } catch (error) {
        const contextError = ['turn_not_found', 'turn_context_mismatch', 'target_not_found','invalid_entry_link','invalid_entry_context'].includes(error?.code);
        return { toast: { type: 'warning', content: contextError ? '这条回答已失效或不属于当前会话' :
            error?.code === 'reason_selection_limit' ? '扩展原因和自定义原因合计最多 8 个' : error?.code === 'invalid_reason' ? '原因目录已更新，请重新选择或打开补充详情' : error?.code === 'invalid_field' ? '自定义原因最多 8 个，每个不超过 60 字' : '反馈未保存，请重试' } };
    }
}


export {
  parsePortalCardAction,
  handlePortalCardAction,
};
