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
import * as crypto_1 from 'node:crypto';
import * as lark_logger_1 from '../core/lark-logger.js';
import { LarkClient } from '../core/lark-client.js';
import { getLarkAccount } from '../core/accounts.js';
import { resolveUserName } from '../messaging/inbound/user-name-cache.js';
import { batchUpdateCardElements, convertMessageToCardId } from '../card/cardkit.js';
import { updateCardFeishu } from '../messaging/outbound/send.js';
import * as store_1 from './store.js';
import * as card_1 from './card.js';
const log = (0, lark_logger_1.larkLogger)('feedback/card-refresh');
const refreshQueues = new Map();
const REFRESH_DEBOUNCE_MS = 180;
function isObject(value: any) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function decodeJson(value: any) {
  let current = value;
  for (let depth = 0; depth < 3 && typeof current === 'string'; depth += 1) {
    try {
      current = JSON.parse(current);
    } catch {
      return null;
    }
  }
  return isObject(current) ? current : null;
}
function extractCard(value: any): any {
  const decoded = decodeJson(value);
  if (!decoded) return null;
  if (Array.isArray(decoded.elements) || Array.isArray(decoded.body?.elements)) {
    return decoded;
  }
  for (const key of ['card', 'content', 'raw_card_content']) {
    if (decoded[key] !== undefined) {
      const nested = extractCard(decoded[key]);
      if (nested) return nested;
    }
  }
  return null;
}
async function fetchRawCard(cfg: any, accountId: any, messageId: any) {
  // Keep SDK-backed modules lazy. Besides shortening the callback load path,
  // this lets the pure feedback handler/store fixtures run without the host
  // OpenClaw package installed next to the source fixture.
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
async function withTimeout(promise: any, timeoutMs: any) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve: any) => {
        timer = setTimeout(() => resolve({}), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function refreshIdentitySnapshot(params: any, settings: any) {
  if (settings.identity?.display === 'none' || settings.identity?.display === 'off' || !params.actorId) return;
  if (params.actorName) {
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
  if (params.actorIdType !== 'open_id') return;
  const account = getLarkAccount(params.cfg, params.accountId);
  const resolved = await withTimeout(
    resolveUserName({
      account,
      openId: params.actorId,
      log: (...args: any) => log.debug(args.map(String).join(' ')),
    }),
    1000,
  );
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
async function refreshFeedbackCardNow(params: any) {
  const settings = (0, store_1.resolveFeedbackConfig)(params.cfg, params.accountId);
  if (!settings?.enabled || settings.card?.refresh === false) return { updated: false, reason: 'disabled' };
  try {
    await refreshIdentitySnapshot(params, settings);
  } catch (error: any) {
    log.debug('feedback identity snapshot refresh skipped', {
      accountId: params.accountId,
      error: String(error),
    });
  }
  const summary = (0, store_1.queryFeedbackTurnAggregate)({
    cfg: params.cfg,
    feedbackConfig: settings,
    accountId: params.accountId,
    turnId: params.turnId,
    messageId: params.messageId,
    chatId: params.chatId,
    actorOpenId: params.actorId,
  });
  if (!summary) return { updated: false, reason: 'turn_not_found' };
  let cardId: any = null;
  try {
    cardId = await convertMessageToCardId({
      cfg: params.cfg,
      accountId: params.accountId,
      messageId: params.messageId,
    });
  } catch (error: any) {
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
    await batchUpdateCardElements({
      cfg: params.cfg,
      accountId: params.accountId,
      cardId,
      sequence: reservation.sequence,
      uuid: (0, crypto_1.randomUUID)(),
      elements: (0, card_1.buildFeedbackElementUpdates)(params.turnId, summary),
    });
    return {
      updated: true,
      transport: 'cardkit',
      summary,
    };
  }
  const existing = await fetchRawCard(params.cfg, params.accountId, params.messageId);
  const updated = (0, card_1.replaceFeedbackElements)(existing, params.turnId, summary);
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
function scheduleFeedbackCardRefresh(params: any) {
  if (!params?.cfg || !params.accountId || !params.turnId || !params.messageId) return;
  const key = `${params.accountId}\0${params.messageId}`;
  let entry = refreshQueues.get(key);
  if (!entry) {
    entry = {
      latest: params,
      timer: null,
      tail: Promise.resolve(),
    };
    refreshQueues.set(key, entry);
  } else {
    entry.latest = params;
  }
  if (entry.timer) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    const refreshParams = entry.latest;
    const running = entry.tail
      .catch(() => undefined)
      .then(() => refreshFeedbackCardNow(refreshParams))
      .catch((error: any) => {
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

export { refreshFeedbackCardNow, scheduleFeedbackCardRefresh };
