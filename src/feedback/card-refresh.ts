// @ts-nocheck
import * as crypto_1 from 'node:crypto';
import * as lark_logger_1 from '../core/lark-logger.js';
import * as card_1 from './card.js';
import * as store_1 from './store.js';
import * as user_basic_info_1 from '../core/user-basic-info.js';
import * as portal_store_1 from './portal-store.js';
import * as lark_client_1 from '../core/lark-client';
import * as accounts_1 from '../core/accounts';
import * as user_name_cache_1 from '../messaging/inbound/user-name-cache';
import * as cardkit_1 from '../card/cardkit';
import * as send_1 from '../messaging/outbound/send';
/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Best-effort, same-message refresh for collaborative answer feedback.
 *
 * The callback path persists feedback and returns its toast synchronously.
 * This module runs afterwards, serializes updates per answer message, resolves
 * an optional short-lived display-name snapshot, and updates the same answer.
 * CardKit answers atomically replace two stable feedback elements; legacy IM
 * cards retain the raw-card lookup plus same-message PATCH fallback.
 */
const log = (0, lark_logger_1.larkLogger)('feedback/card-refresh');
const refreshQueues = new Map();
const REFRESH_DEBOUNCE_MS = 180;
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function decodeJson(value) {
    let current = value;
    for (let depth = 0; depth < 3 && typeof current === 'string'; depth += 1) {
        try {
            current = JSON.parse(current);
        }
        catch {
            return null;
        }
    }
    return isObject(current) ? current : null;
}
function extractCard(value) {
    const decoded = decodeJson(value);
    if (!decoded)
        return null;
    if (Array.isArray(decoded.elements) || Array.isArray(decoded.body?.elements) || Array.isArray(decoded.body?.property?.elements)) {
        return decoded;
    }
    for (const key of ['json_card', 'card', 'content', 'raw_card_content']) {
        if (decoded[key] !== undefined) {
            const nested = extractCard(decoded[key]);
            if (nested)
                return nested;
        }
    }
    return null;
}
async function fetchRawCard(cfg, accountId, messageId) {
    // Keep SDK-backed modules lazy. Besides shortening the callback load path,
    // this lets the pure feedback handler/store fixtures run without the host
    // OpenClaw package installed next to the source fixture.
    const { LarkClient } = lark_client_1;
    const client = LarkClient.fromCfg(cfg, accountId).sdk;
    const response = await client.request({
        method: 'GET',
        url: '/open-apis/im/v1/messages/mget',
        params: {
            message_ids: messageId,
            user_id_type: 'open_id',
            card_msg_content_type: 'raw_card_content',
        },
    });
    if (response?.code && response.code !== 0) {
        throw new Error(`message lookup failed: code=${response.code}`);
    }
    const item = response?.data?.items?.[0];
    if (!item || item.msg_type !== 'interactive') {
        throw new Error('answer message is not an interactive card');
    }
    const card = extractCard(item.body?.content);
    if (!card) {
        throw new Error('answer card raw content is unavailable');
    }
    return card;
}
async function withTimeout(promise, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((resolve) => {
                timer = setTimeout(() => resolve({}), timeoutMs);
                timer.unref?.();
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
async function refreshIdentitySnapshot(params, settings) {
    if (settings.identity?.display === 'none' || settings.identity?.display === 'off' || !params.actorId)
        return;
    if (user_basic_info_1.displayName(params.actorName)) {
        (0, store_1.upsertFeedbackActorProfile)({
            cfg: params.cfg,
            feedbackConfig: settings,
            accountId: params.accountId,
            actorOpenId: params.actorId,
            displayName: params.actorName,
            source: 'callback',
            observedAtMs: params.occurredAtMs,
        });
        return;
    }
    if (params.actorIdType !== 'open_id')
        return;
    const { getLarkAccount } = accounts_1;
    const { resolveUserName } = user_name_cache_1;
    const account = getLarkAccount(params.cfg, params.accountId);
    const resolved = await withTimeout(resolveUserName({
        account,
        openId: params.actorId,
        log: (...args) => log.debug(args.map(String).join(' ')),
    }), 1000);
    if (resolved?.name) {
        (0, store_1.upsertFeedbackActorProfile)({
            cfg: params.cfg,
            feedbackConfig: settings,
            accountId: params.accountId,
            actorOpenId: params.actorId,
            displayName: resolved.name,
            source: 'contact',
            observedAtMs: params.occurredAtMs,
        });
    }
}
/**
 * Refresh one answer's public aggregate in-place. Exported for deterministic
 * tests; normal callback paths use scheduleFeedbackCardRefresh().
 */
async function refreshFeedbackCardNow(params) {
    const settings = (0, store_1.resolveFeedbackConfig)(params.cfg, params.accountId);
    if (!settings?.enabled || settings.card?.refresh === false)
        return { updated: false, reason: 'disabled' };
    try {
        await refreshIdentitySnapshot(params, settings);
    }
    catch (error) {
        log.debug('feedback identity snapshot refresh skipped', {
            accountId: params.accountId,
            error: String(error),
        });
    }
    let summary = (0, store_1.queryFeedbackTurnAggregate)({
        cfg: params.cfg,
        feedbackConfig: settings,
        accountId: params.accountId,
        turnId: params.turnId,
        messageId: params.messageId,
        chatId: params.chatId,
        actorOpenId: params.actorId,
    });
    if (!summary)
        return { updated: false, reason: 'turn_not_found' };
    // Inspect the original card before choosing a renderer. A legacy card has
    // no portal node and must retain its two-root layout after upgrade.
    let original;
    try { original = await fetchRawCard(params.cfg, params.accountId, params.messageId); }
    catch (error) { log.debug('feedback card layout could not be verified', {accountId:params.accountId}); }
    if (!original) return {updated:false,reason:'layout_unverified'};
    const roots = original ? (original.body?.elements ?? original.body?.property?.elements ?? original.elements ?? []) : [];
    const portalForCard = original && roots.some(e=>(e?.element_id ?? e?.id)==='ocl_fb_portal') ? settings.portal : undefined;
    if (portalForCard?.enabled) {
        const store = (0, store_1.getFeedbackStore)({ cfg: params.cfg, feedbackConfig: settings, accountId: params.accountId });
        summary = new (portal_store_1.PortalStore)(store,{reasonCatalog:settings.reasonCatalog}).decorateSummary(params.turnId, summary);
        summary.customReasonOpen = Boolean(params.customReasonOpen);
    }
    let cardId = null;
    try {
        const { convertMessageToCardId } = cardkit_1;
        cardId = await convertMessageToCardId({
            cfg: params.cfg,
            accountId: params.accountId,
            messageId: params.messageId,
        });
    }
    catch (error) {
        // A regular IM interactive card has no CardKit entity. Its existing
        // full-card PATCH path remains the compatibility fallback below.
        log.debug('answer is not resolvable as a CardKit card', {
            accountId: params.accountId,
            messageId: params.messageId,
            error: String(error),
        });
    }
    if (cardId) {
        const reservation = (0, store_1.reserveFeedbackCardSequence)({
            cfg: params.cfg,
            feedbackConfig: settings,
            accountId: params.accountId,
            turnId: params.turnId,
            messageId: params.messageId,
            chatId: params.chatId,
        });
        if (!reservation) {
            return { updated: false, reason: 'turn_not_found' };
        }
        const { batchUpdateCardElements } = cardkit_1;
        try {
        await batchUpdateCardElements({
            cfg: params.cfg,
            accountId: params.accountId,
            cardId,
            sequence: reservation.sequence,
            uuid: (0, crypto_1.randomUUID)(),
            elements: (0, card_1.buildFeedbackElementUpdates)(
                params.turnId,
                summary,
                portalForCard,
            ),
        });
        return { updated:true,transport:'cardkit',summary };
        } catch (error) {
            // A stale/missing root must not discard the already saved feedback.
            // Fall back once to the verified raw card, keeping its answer intact.
            if (!original) throw error;
            log.debug('feedback partial update unavailable; preserving raw layout');
        }
    }
    const existing = original ?? await fetchRawCard(params.cfg, params.accountId, params.messageId);
    // Feishu may return its normalized id/property render tree. It is valid
    // for identifying CardKit roots, but is not a writable IM card DSL. Never
    // send that tree back as a full-card replacement.
    if (!Array.isArray(existing.elements) && !Array.isArray(existing.body?.elements))
        return {updated:false,reason:'platform_raw_card_not_editable'};
    const updated = (0, card_1.replaceFeedbackElements)(
        existing,
        params.turnId,
        summary,
        portalForCard,
    );
    const { updateCardFeishu } = send_1;
    await updateCardFeishu({
        cfg: params.cfg,
        accountId: params.accountId,
        messageId: params.messageId,
        card: updated,
    });
    return {
        updated: true,
        transport: 'im',
        summary,
    };
}
/**
 * Queue a non-blocking refresh. Calls for the same message are serialized so
 * every repaint reads the newest aggregate and stale concurrent PATCHes cannot
 * become the final visible state.
 */
function scheduleFeedbackCardRefresh(params) {
    if (!params?.cfg || !params.accountId || !params.turnId || !params.messageId)
        return;
    const key = `${params.accountId}\0${params.messageId}`;
    let entry = refreshQueues.get(key);
    if (!entry) {
        entry = {
            latest: params,
            timer: null,
            tail: Promise.resolve(),
        };
        refreshQueues.set(key, entry);
    }
    else {
        entry.latest = params;
    }
    if (entry.timer)
        return;
    entry.timer = setTimeout(() => {
        entry.timer = null;
        const refreshParams = entry.latest;
        const running = entry.tail
            .catch(() => undefined)
            .then(() => refreshFeedbackCardNow(refreshParams))
            .catch((error) => {
            log.warn('feedback card refresh failed', {
                accountId: refreshParams.accountId,
                turnId: refreshParams.turnId,
                messageId: refreshParams.messageId,
                error: String(error),
            });
        });
        entry.tail = running;
        void running.finally(() => {
            if (!entry.timer && entry.tail === running) {
                refreshQueues.delete(key);
            }
        });
    }, REFRESH_DEBOUNCE_MS);
    entry.timer.unref?.();
}

export {
  refreshFeedbackCardNow,
  scheduleFeedbackCardRefresh,
};
