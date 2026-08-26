/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Typing indicator management for the Lark/Feishu channel plugin.
 *
 * Feishu does not expose a first-class "typing indicator" API the way
 * some other messaging platforms do. Instead, this module simulates a
 * typing state by adding a recognisable emoji reaction (the "Typing"
 * emoji) to the user's message while the bot is processing, and
 * removing it once the response is ready.
 *
 * This provides a lightweight visual cue that the bot has acknowledged
 * the message and is working on a reply.
 */
import * as lark_client_1 from '../../core/lark-client.js';
import * as accounts_1 from '../../core/accounts.js';
import * as targets_1 from '../../core/targets.js';
import * as message_unavailable_1 from '../../core/message-unavailable.js';
import * as lark_logger_1 from '../../core/lark-logger.js';
import * as reactions_1 from './reactions.js';
const log = (0, lark_logger_1.larkLogger)('outbound/typing');
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
/**
 * The emoji type used to represent the typing indicator.
 *
 * "Typing" is a built-in Feishu emoji that shows a pencil / keyboard
 * animation, making it a natural choice for a typing cue.
 */
const TYPING_EMOJI_TYPE = 'Typing';
/**
 * Resolve the account-scoped typing indicator settings.
 *
 * Configuration normally passes through FeishuConfigSchema, but runtime config
 * snapshots can come from older files or hot reloads. Keep this boundary
 * defensive: only exact Feishu emoji identifiers are accepted, with the
 * established "Typing" reaction as the safe fallback.
 */
function resolveTypingIndicatorConfig(cfg: any, accountId: any) {
  const feishuCfg = (0, accounts_1.getLarkAccount)(cfg, accountId).config;
  const enabled = feishuCfg?.typingIndicator !== false;
  const configuredEmoji =
    typeof feishuCfg?.typingIndicatorEmoji === 'string' ? feishuCfg.typingIndicatorEmoji.trim() : '';
  const emojiType = reactions_1.VALID_FEISHU_EMOJI_TYPES.has(configuredEmoji) ? configuredEmoji : TYPING_EMOJI_TYPE;
  if (configuredEmoji && emojiType === TYPING_EMOJI_TYPE && configuredEmoji !== TYPING_EMOJI_TYPE) {
    log.warn(`Invalid typingIndicatorEmoji; falling back to Typing`, {
      accountId,
      configuredEmoji,
    });
  }
  return { enabled, emojiType };
}
// ---------------------------------------------------------------------------
// addTypingIndicator
// ---------------------------------------------------------------------------
/**
 * Add a typing indicator to a message by creating an emoji reaction.
 *
 * The reaction is added silently -- any errors (network issues, missing
 * permissions, rate limits) are caught and logged rather than propagated
 * to the caller. This ensures that a failure to show the typing cue
 * never blocks the actual message processing.
 *
 * @param params.cfg       - Plugin configuration with Feishu credentials.
 * @param params.messageId - The message ID to add the typing reaction to.
 * @param params.accountId - Optional account identifier for multi-account setups.
 * @returns A state object that should be passed to {@link removeTypingIndicator}.
 */
async function addTypingIndicator(params: any) {
  const { cfg, messageId, accountId } = params;
  // 规范化 message_id，处理合成 ID（如 "om_xxx:auth-complete"）
  const normalizedId = (0, targets_1.normalizeMessageId)(messageId);
  const state: any = {
    messageId: normalizedId, // 保存规范化后的 ID
    reactionId: null,
  };
  const typingConfig = resolveTypingIndicatorConfig(cfg, accountId);
  if (!typingConfig.enabled) {
    return state;
  }
  try {
    const client = lark_client_1.LarkClient.fromCfg(cfg, accountId).sdk;
    const response = await (0, message_unavailable_1.runWithMessageUnavailableGuard)({
      messageId: normalizedId,
      operation: 'im.messageReaction.create(typing)',
      fn: () =>
        client.im.messageReaction.create({
          path: {
            message_id: normalizedId,
          },
          data: {
            reaction_type: {
              emoji_type: typingConfig.emojiType,
            },
          },
        }),
    });
    state.reactionId = response?.data?.reaction_id ?? null;
  } catch (error: any) {
    if ((0, message_unavailable_1.isMessageUnavailableError)(error)) {
      log.debug(`Skip add typing indicator for unavailable message`, { messageId: normalizedId });
      return state;
    }
    // Silently swallow the error. The typing indicator is a best-effort
    // visual cue and must not interfere with message processing.
    log.debug(`Failed to add typing indicator`, {
      messageId,
      error: error instanceof Error ? error.message : error,
    });
  }
  return state;
}
// ---------------------------------------------------------------------------
// removeTypingIndicator
// ---------------------------------------------------------------------------
/**
 * Remove a previously added typing indicator reaction from a message.
 *
 * If the indicator was never successfully added (reactionId is null),
 * this function is a no-op. Errors are silently caught so removal
 * failures do not disrupt downstream logic.
 *
 * @param params.cfg   - Plugin configuration with Feishu credentials.
 * @param params.state - The typing indicator state returned by {@link addTypingIndicator}.
 * @param params.accountId - Optional account identifier for multi-account setups.
 */
async function removeTypingIndicator(params: any) {
  const { cfg, state, accountId } = params;
  const reactionId = state.reactionId;
  if (!reactionId) {
    // Nothing to remove -- the indicator was never added or the add
    // call did not return a reaction ID.
    return;
  }
  try {
    const client = lark_client_1.LarkClient.fromCfg(cfg, accountId).sdk;
    await (0, message_unavailable_1.runWithMessageUnavailableGuard)({
      messageId: state.messageId,
      operation: 'im.messageReaction.delete(typing)',
      fn: () =>
        client.im.messageReaction.delete({
          path: {
            message_id: state.messageId,
            reaction_id: reactionId,
          },
        }),
    });
  } catch (error: any) {
    if ((0, message_unavailable_1.isMessageUnavailableError)(error)) {
      log.debug(`Skip remove typing indicator for unavailable message`, { messageId: state.messageId });
      return;
    }
    // Silently swallow the error. A leftover reaction is acceptable;
    // it will not confuse the user and will disappear if the message
    // is deleted or the reaction is manually removed.
    log.debug(`Failed to remove typing indicator`, {
      messageId: state.messageId,
      error: error instanceof Error ? error.message : error,
    });
  }
}

export { addTypingIndicator, removeTypingIndicator };
