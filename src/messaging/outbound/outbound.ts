// SPDX-License-Identifier: MIT

/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Outbound message adapter for the Lark/Feishu channel plugin.
 *
 * Exposes a `ChannelOutboundAdapter` that the OpenClaw core uses to deliver
 * agent-generated replies back to Feishu chats. The adapter translates SDK
 * parameters and delegates to standalone sending functions.
 */

import * as crypto from 'node:crypto';
import type { ClawdbotConfig } from '../../core/sdk-compat';
import type { ChannelOutboundAdapter } from 'openclaw/plugin-sdk/channel-send-result';
import { LarkClient } from '../../core/lark-client';
import { getLarkAccount } from '../../core/accounts';
import { larkLogger } from '../../core/lark-logger';
import { parseFeishuRouteTarget } from '../../core/targets';
import {
  isValidFeishuMessageId,
  normalizeFeishuMessageId as normalizeMessageId,
  parseFeishuSessionScope,
  stripFeishuTargetPrefix,
} from '../../core/feishu-message-id';
import { resolveActiveController } from '../../card/streaming-card-controller';
import { buildCardContent, toCardKit2 } from '../../card/builder';
import { cardHasChartElements } from '../../card/chart-elements';
import { updateCardKitCard } from '../../card/cardkit';
import { sanitizeTextSegmentsForCard } from '../../card/card-error';
import { resolveFooterConfig } from '../../core/footer-config';
import { optimizeMarkdownStyle } from '../../card/markdown-style';
import { updateCardFeishu } from './send';
import {
  consumeRestartRecoveryCard,
  findRestartRecoveryCard,
  getRestartRecoveryProgressSummary,
  peekOutboundSessionRouteHint,
  recordOutboundSessionRouteHint,
  withRestartRecoveryLock,
} from '../../card/restart-card-recovery';
import {
  deliverBackgroundTaskCard,
  markRunBackgroundContinuation,
  resolveBackgroundFeedbackConfig,
  resolveBackgroundFooterMetrics,
  resolveSessionIdForKey,
} from '../../card/background-task-card';
import { finalizeFeedbackTurn, registerFeedbackTurn } from '../../feedback/store';
import { isCommentTarget } from '../../core/comment-target';
import { isSyntheticTarget } from '../../core/synthetic-target';
import type { FeishuSendResult } from '../types';
import {
  looksLikeFeishuCardJson,
  sendCardLark,
  sendCommentReplyLark,
  sendMediaLark,
  sendTextLark,
} from './deliver';
import { ensureMention, normalizeOutboundMentions } from './outbound-mention';
import { currentBotPeerContext } from './bot-peer-context';

/**
 * Apply the outbound mention safety net for the current send:
 *  - rewrite LLM-emitted @-shapes into Feishu's standard <at> element
 *  - when the dispatch layer marked the current reply as bot→bot in a
 *    group (via `runWithBotPeerContext`), guarantee the peer bot is
 *    explicitly @-mentioned so Feishu delivers the message at all.
 */
function applyOutboundMentions(text: string, chatId: string): string {
  const normalized = normalizeOutboundMentions(text, chatId);
  const peer = currentBotPeerContext();
  // De-dupe the peer @ across chunks: once it has appeared on one chunk
  // (model-written or injected), later chunks of the same dispatch skip it.
  // Mirrors normalizeFeishuOutboundText in send.ts so both outbound paths
  // behave the same and a long multi-chunk reply doesn't @ the peer repeatedly.
  if (!peer || peer.mentioned) return normalized;
  const out = ensureMention(normalized, peer.peerOpenId, peer.peerName);
  if (out.includes(`user_id="${peer.peerOpenId}"`)) {
    peer.mentioned = true;
  }
  return out;
}

const log = larkLogger('outbound/outbound');

// ---------------------------------------------------------------------------
// channelData.feishu contract
// ---------------------------------------------------------------------------

/**
 * Channel-specific payload for Feishu, carried in `ReplyPayload.channelData.feishu`.
 *
 * Callers (skills, tools, programmatic code) populate this structure to send
 * Feishu-native content that the standard text/media path cannot express.
 *
 * Both card v1 (Message Card) and v2 (CardKit) formats are supported.
 * The Feishu server distinguishes the version by the presence of `schema: "2.0"`.
 *
 * @example
 * ```ts
 * // --- v1 Message Card (default) ---
 * const v1Reply: ReplyPayload = {
 *   channelData: {
 *     feishu: {
 *       card: {
 *         config: { wide_screen_mode: true },
 *         header: {
 *           title: { tag: "plain_text", content: "Task Created" },
 *           template: "green",
 *         },
 *         elements: [
 *           { tag: "div", text: { tag: "lark_md", content: "**Title:** Fix login bug" } },
 *           { tag: "action", actions: [
 *             { tag: "button", text: { tag: "plain_text", content: "View" }, type: "primary", url: "https://..." },
 *           ]},
 *         ],
 *       },
 *     },
 *   },
 * };
 *
 * // --- v2 CardKit ---
 * const v2Reply: ReplyPayload = {
 *   channelData: {
 *     feishu: {
 *       card: {
 *         schema: "2.0",
 *         config: { wide_screen_mode: true },
 *         header: {
 *           title: { tag: "plain_text", content: "Task Created" },
 *           template: "green",
 *         },
 *         body: {
 *           elements: [
 *             { tag: "markdown", content: "**Title:** Fix login bug" },
 *           ],
 *         },
 *       },
 *     },
 *   },
 * };
 * ```
 */
export interface FeishuChannelData {
  /**
   * A complete Feishu interactive card JSON object (v1 or v2).
   *
   * The card is sent as-is via `msg_type: "interactive"`. The Feishu server
   * uses the presence of `schema: "2.0"` to determine the card version.
   *
   * **v1 (Message Card)** — default when no `schema` field is present.
   * Top-level fields: `config`, `header`, `elements`.
   * Element tags: `div`, `action`, `button`, `button_group`, `note`,
   * `img`, `hr`, `column_set`, `markdown` (limited), `lark_md` (in div.text).
   *
   * **v2 (CardKit)** — activated by `schema: "2.0"`.
   * Top-level fields: `schema`, `config`, `header`, `body.elements`.
   * Element tags: `markdown`, `plain_text`, `hr`, `collapsible_panel`,
   * `column_set`, `table`, `image`, `button`, `select_static`, `overflow`.
   * Not supported in v2: `action`, `button_group`, `note`, `div` + `lark_md`.
   *
   * @see https://open.larkoffice.com/document/feishu-cards/card-json-v2-structure (v2)
   * @see https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-components (v1)
   */
  card?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Shared context resolution
// ---------------------------------------------------------------------------

/**
 * Common send context extracted from outbound adapter parameters.
 */
interface FeishuSendContext {
  cfg: ClawdbotConfig;
  to: string;
  replyToMessageId?: string;
  replyInThread: boolean;
  threadId?: string;
  accountId?: string;
}

/**
 * Map adapter-level parameters to internal send context.
 *
 * Mirrors the pattern used by Telegram (`resolveTelegramSendContext`) and
 * Slack (`sendSlackOutboundMessage`) to centralise parameter mapping.
 */
export function resolveFeishuSendContext(params: {
  cfg: ClawdbotConfig;
  to: string;
  accountId?: string | null;
  replyToId?: string | null;
  threadId?: string | number | null;
}): FeishuSendContext {
  const routeTarget = parseFeishuRouteTarget(params.to);
  const explicitThreadId =
    params.threadId != null && String(params.threadId).trim() !== '' ? String(params.threadId).trim() : undefined;
  const effectiveThreadId = explicitThreadId ?? routeTarget.threadId;

  const rawExplicitReplyToId = params.replyToId?.trim() || undefined;
  const normalizedExplicitReplyToId = normalizeMessageId(rawExplicitReplyToId);
  const validExplicitReplyToId =
    normalizedExplicitReplyToId && isValidFeishuMessageId(normalizedExplicitReplyToId)
      ? normalizedExplicitReplyToId
      : undefined;
  if (rawExplicitReplyToId && !validExplicitReplyToId) {
    log.warn(
      `ignoring non-Feishu replyToId "${rawExplicitReplyToId}" (falling back to route/thread anchor if valid)`,
    );
  }

  const normalizedRouteReplyToId = normalizeMessageId(routeTarget.replyToMessageId);
  const validRouteReplyToId =
    normalizedRouteReplyToId && isValidFeishuMessageId(normalizedRouteReplyToId)
      ? normalizedRouteReplyToId
      : undefined;

  const normalizedThreadAnchor = normalizeMessageId(effectiveThreadId);
  const validThreadReplyAnchor =
    normalizedThreadAnchor && isValidFeishuMessageId(normalizedThreadAnchor)
      ? normalizedThreadAnchor
      : undefined;

  const replyToMessageId = validExplicitReplyToId ?? validRouteReplyToId ?? validThreadReplyAnchor;
  const replyInThread = Boolean(effectiveThreadId);

  if (!validExplicitReplyToId && validRouteReplyToId) {
    log.info('resolved reply target from encoded originating route');
  } else if (!validExplicitReplyToId && !validRouteReplyToId && validThreadReplyAnchor) {
    log.info(`resolved reply target from Feishu thread root ${validThreadReplyAnchor}`);
  }

  return {
    cfg: params.cfg,
    to: routeTarget.target,
    replyToMessageId,
    replyInThread,
    threadId: effectiveThreadId,
    accountId: params.accountId ?? undefined,
  };
}

/**
 * Decide whether a `reply_payload_sending` event carrying a `tool` summary
 * payload should be cancelled for Feishu.
 *
 * Normal inbound Feishu turns own an active `StreamingCardController` that
 * folds tool payloads into the card's collapsed tool-use panel. Background
 * session events (`restart-resume`, `cron`, `subagent announce`) and static
 * fallbacks have no active card controller; without suppression, verbose mode
 * blasts raw `Exec` / `Read: /opt/tiger/...` bubbles directly into chats and
 * leaks internal filesystem paths.
 */
export function shouldSuppressFeishuOutboundToolPayload(
  event: {
    kind?: string;
    channel?: string;
    sessionKey?: string;
    runId?: string;
    payload?: {
      interactive?: unknown;
      btw?: unknown;
      audioAsVoice?: unknown;
      mediaUrl?: string;
      mediaUrls?: string[];
      channelData?: Record<string, unknown>;
    };
  },
  ctx?: { channelId?: string; sessionKey?: string; runId?: string },
): boolean {
  if (event?.kind !== 'tool') return false;
  const channel = (event.channel ?? ctx?.channelId ?? '').trim().toLowerCase();
  if (channel !== 'feishu') return false;

  const payload = event.payload;
  if (!payload) return true;
  if (payload.interactive || payload.btw || payload.audioAsVoice) return false;
  if (payload.mediaUrl || (Array.isArray(payload.mediaUrls) && payload.mediaUrls.length > 0)) return false;
  const execApproval =
    payload.channelData && typeof payload.channelData === 'object' && !Array.isArray(payload.channelData)
      ? payload.channelData.execApproval
      : undefined;
  if (execApproval && typeof execApproval === 'object' && !Array.isArray(execApproval)) return false;

  const activeController = resolveActiveController({
    runId: event.runId ?? ctx?.runId,
    sessionKey: event.sessionKey ?? ctx?.sessionKey,
    channelId: 'feishu',
  });
  return !activeController;
}

export interface ReplyPayloadSendingDecision {
  cancel: boolean;
  reason?: string;
}

const SILENT_OUTBOUND_TOKEN_RE = /^NO_REPLY$/i;
const BARE_CORE_TOOL_FAILURE_RE =
  /^⚠️\s+(?:[^\n]{1,48}?\s+)?(?:Process|Exec|Bash|Read|Write|Edit|Apply Patch|Ls|Find|Grep)\b[^\n]{0,120}\b(?:failed|blocked|timed out)\b[^\n]{0,120}$/iu;
const INTERNAL_YIELD_DIAGNOSTIC_RE =
  /^⚠️\s*Turn yielded without a continuation source\.\s*Send a message to resume\.$/i;
const LEADING_TOOL_EMOJI_RE = /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s+)+/u;
const WRAPPED_MARKDOWN_TOKEN_RE = /^(?:\*\*([^*]+)\*\*|`([^`]+)`|_([^_]+)_)$/;
const BARE_BLOCK_TOOL_WITH_DETAIL_RE =
  /^(?:(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s+)?(?:Read|Write|Edit|Apply Patch|Ls|Find|Grep|Process|Exec|Bash|Yield|Sub-agent|Subagents)):\s*(?:\/|~\/|\.\.?\/|[a-z0-9_-]{1,32}\b)[^\n]{0,220}$/iu;

const OPENCLAW_TOOL_SUMMARY_LABELS = new Set([
  'exec',
  'yield',
  'bash',
  'shell',
  'process',
  'background shell',
  'terminal',
  'read',
  'write',
  'edit',
  'apply patch',
  'ls',
  'find',
  'grep',
  'browser',
  'canvas',
  'cron',
  'tool call',
  'sub-agent',
  'subagents',
  'wait for agents',
  'session status',
  'session send',
  'session history',
  'session search',
  'sessions',
  'session settings',
  'web fetch',
  'web search',
  'memory search',
  'memory get',
  'pdf',
  'tts',
  'view image',
  'image',
  'api',
  'gateway',
  'plugins',
  'nodes',
  'progress card',
  'structured output',
  'knowledge record',
  'knowledge remember',
  'computer',
  'mobile ui',
  'screen',
  'theme',
  'portal',
  'personal instructions',
  'presence',
  'attach',
  'dashboard',
  'get goal',
  'create goal',
  'update goal',
  'ask user',
  'secrets',
  'suggest task',
  'dismiss task',
  'skill workshop',
  'skill library',
  'openclaw',
  'github publish',
  'github identity status',
  'conversations',
  'conversation send',
  'conversation turn',
  'transcripts',
]);

/**
 * True when outbound text is solely OpenClaw's internal silent reply token
 * (`NO_REPLY`), which must never be posted to a Feishu chat or thread.
 */
export function isSilentOutboundText(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  return trimmed.length === 8 && SILENT_OUTBOUND_TOKEN_RE.test(trimmed);
}

/**
 * True when outbound text is OpenClaw's internal diagnostic warning emitted
 * when `sessions_yield` runs alongside a background `exec` watcher (which
 * OpenClaw does not treat as a yield continuation source).
 */
export function isInternalYieldDiagnosticWarning(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  return INTERNAL_YIELD_DIAGNOSTIC_RE.test(trimmed);
}

/**
 * True when outbound text is a bare single-line OpenClaw built-in tool label
 * (e.g. `Exec`, `Yield`, `Process`, `Read`) leaked via `onQueuedFollowupReplyBatch`
 * as `kind: 'block'` when no active `StreamingCardController` owns the turn.
 */
export function isBareOpenClawToolSummaryLabel(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.length > 64) return false;
  let candidate = trimmed.replace(LEADING_TOOL_EMOJI_RE, '').trim();
  const wrapped = WRAPPED_MARKDOWN_TOKEN_RE.exec(candidate);
  if (wrapped) {
    candidate = (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? '').trim();
  }
  if (!candidate) return false;
  return OPENCLAW_TOOL_SUMMARY_LABELS.has(candidate.toLowerCase());
}

/**
 * True when a non-card `block` payload is a raw OpenClaw tool summary line
 * (either bare label like `Exec`/`Yield` or `Read: /path/...`).
 */
export function isNonCardBlockToolSummary(text: string | undefined | null): boolean {
  if (isBareOpenClawToolSummaryLabel(text)) return true;
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  return BARE_BLOCK_TOOL_WITH_DETAIL_RE.test(trimmed);
}

/**
 * True when outbound text is a bare single-line OpenClaw core tool-failure
 * fallback warning (e.g. `⚠️ Process failed`, `⚠️ Exec timed out after 10s.`)
 * synthesized when a background turn had no user-facing reply. Deliberately
 * excludes agent/model/auth notices (`⚠️ Agent failed before reply: ...`,
 * `⚠️ Model login failed ...`) and multi-line explanations.
 */
export function isBareCoreToolFailureWarning(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  return BARE_CORE_TOOL_FAILURE_RE.test(trimmed);
}

/**
 * Unified `reply_payload_sending` policy gate for Feishu:
 * 1. Block cross-scope diffusion (e.g., a group or thread session trying to
 *    route a reply to a DM `ou_*` or a different `oc_*` chat).
 * 2. Suppress raw non-card `tool` summary bubbles (`Exec`, `Read: /opt/tiger/...`).
 * 3. Suppress silent `NO_REPLY` tokens, internal `Turn yielded without a
 *    continuation source` diagnostics, bare non-card `block` tool labels
 *    (`Exec`, `Yield`, `Read: /...`), and bare core tool-failure warnings.
 * 4. Record short-TTL route hints (sessionKey + threadId + runId + replyKind +
 *    sessionId) so downstream `feishuOutbound` preserves strict thread isolation,
 *    recovers interrupted restart cards, and routes background continuations
 *    through the Mode A live-updating tracker card.
 */
export function evaluateFeishuReplyPayloadSending(
  event: {
    kind?: string;
    channel?: string;
    sessionKey?: string;
    runId?: string;
    payload?: {
      text?: string;
      interactive?: unknown;
      btw?: unknown;
      audioAsVoice?: unknown;
      mediaUrl?: string;
      mediaUrls?: string[];
      channelData?: Record<string, unknown>;
    };
  },
  ctx?: { channelId?: string; accountId?: string; conversationId?: string; sessionKey?: string; runId?: string },
): ReplyPayloadSendingDecision | undefined {
  const channel = (event?.channel ?? ctx?.channelId ?? '').trim().toLowerCase();
  if (channel !== 'feishu') return undefined;

  const sessionKey = event?.sessionKey ?? ctx?.sessionKey;
  const runId = event?.runId ?? ctx?.runId;
  const sessionScope = parseFeishuSessionScope(sessionKey);
  const rawConv = ctx?.conversationId?.trim();
  const normalizedTarget = rawConv ? stripFeishuTargetPrefix(rawConv) : null;

  // 1. Cross-scope / Group->DM diffusion guard
  if (sessionScope && normalizedTarget) {
    if (sessionScope.kind === 'group') {
      if (normalizedTarget.startsWith('ou_') || normalizedTarget !== sessionScope.targetId) {
        log.warn(
          `reply_payload_sending: blocked cross-scope diffusion from group session ${sessionScope.targetId} (thread=${sessionScope.threadId ?? '-'}) to target ${normalizedTarget}`,
        );
        return { cancel: true, reason: 'feishu_cross_scope_diffusion_blocked' };
      }
    } else if (sessionScope.kind === 'direct') {
      if (normalizedTarget.startsWith('oc_')) {
        log.warn(
          `reply_payload_sending: blocked cross-scope diffusion from direct session ${sessionScope.targetId} to group ${normalizedTarget}`,
        );
        return { cancel: true, reason: 'feishu_cross_scope_diffusion_blocked' };
      }
    }
  }

  // 2. Non-card tool summary suppression
  if (shouldSuppressFeishuOutboundToolPayload(event, ctx)) {
    log.debug(
      `reply_payload_sending: suppressed non-card Feishu tool payload (session=${sessionKey ?? '-'})`,
    );
    return { cancel: true, reason: 'feishu_non_card_tool_payload_suppressed' };
  }

  // 3. Silent token, internal yield diagnostic, leaked block tool label & bare tool-failure suppression
  const payload = event?.payload;
  const hasRichAttachment = Boolean(
    payload?.mediaUrl ||
      (Array.isArray(payload?.mediaUrls) && payload.mediaUrls.length > 0) ||
      (payload?.channelData && typeof payload.channelData === 'object' && (payload.channelData as any).feishu?.card),
  );
  if (!hasRichAttachment && typeof payload?.text === 'string') {
    if (isSilentOutboundText(payload.text)) {
      log.info(`reply_payload_sending: suppressed silent NO_REPLY token (session=${sessionKey ?? '-'})`);
      return { cancel: true, reason: 'feishu_silent_reply_token_suppressed' };
    }
    if (isInternalYieldDiagnosticWarning(payload.text)) {
      markRunBackgroundContinuation({ runId, sessionKey });
      log.info(
        `reply_payload_sending: suppressed internal yield diagnostic warning (session=${sessionKey ?? '-'})`,
      );
      return { cancel: true, reason: 'feishu_internal_yield_diagnostic_suppressed' };
    }
    const activeController = resolveActiveController({
      runId,
      sessionKey,
      channelId: 'feishu',
    });
    if (!activeController) {
      if (
        isBareOpenClawToolSummaryLabel(payload.text) ||
        (event?.kind === 'block' && isNonCardBlockToolSummary(payload.text))
      ) {
        log.debug(
          `reply_payload_sending: suppressed leaked non-card tool summary label (kind=${event?.kind ?? '-'}, session=${sessionKey ?? '-'})`,
        );
        return { cancel: true, reason: 'feishu_non_card_tool_summary_suppressed' };
      }
      if (isBareCoreToolFailureWarning(payload.text)) {
        log.info(
          `reply_payload_sending: suppressed bare non-card core tool failure warning (session=${sessionKey ?? '-'})`,
        );
        return { cancel: true, reason: 'feishu_non_card_tool_failure_warning_suppressed' };
      }
    }
  }

  // 4. Record route hint for downstream outbound sendText/sendPayload
  if (sessionScope && (normalizedTarget || sessionScope.targetId)) {
    recordOutboundSessionRouteHint({
      accountId: ctx?.accountId ?? sessionScope.accountId,
      targetId: normalizedTarget ?? sessionScope.targetId,
      sessionKey,
      threadId: sessionScope.threadId,
      runId,
      replyKind: event?.kind,
      sessionId: resolveSessionIdForKey(sessionKey),
    });
  }

  return undefined;
}

export interface MessageSendingDecision {
  cancel?: boolean;
  cancelReason?: string;
}

/**
 * Unified `message_sending` policy gate + route-hint bridge for Feishu.
 *
 * OpenClaw 2026.11 `deliverOutboundPayloads` (used by `subagent_settle`,
 * background `exec` completion, and standalone agent announcements) invokes
 * `message_sending` even when `reply_payload_sending` is not attached.
 * Recording the route hint here ensures Mode A background task cards and
 * restart recovery cards still resolve the originating `sessionKey`,
 * `accountId`, `threadId`, and `sessionId`.
 */
export function evaluateFeishuMessageSending(
  event: {
    to?: string;
    content?: string;
    replyToId?: string;
    threadId?: string;
    metadata?: {
      channel?: string;
      accountId?: string;
      mediaUrls?: unknown[];
    };
  },
  ctx?: {
    channelId?: string;
    accountId?: string;
    conversationId?: string;
    sessionKey?: string;
    runId?: string;
  },
): MessageSendingDecision | undefined {
  const channel = (ctx?.channelId ?? event?.metadata?.channel ?? '').trim().toLowerCase();
  if (channel !== 'feishu') return undefined;

  const sessionKey = ctx?.sessionKey;
  const runId = ctx?.runId;
  const sessionScope = parseFeishuSessionScope(sessionKey);
  const rawTarget = event?.to?.trim() || ctx?.conversationId?.trim();
  const normalizedTarget = rawTarget ? stripFeishuTargetPrefix(rawTarget) : null;

  // 1. Cross-scope / Group->DM diffusion guard
  if (sessionScope && normalizedTarget) {
    if (sessionScope.kind === 'group') {
      if (normalizedTarget.startsWith('ou_') || normalizedTarget !== sessionScope.targetId) {
        log.warn(
          `message_sending: blocked cross-scope diffusion from group session ${sessionScope.targetId} (thread=${sessionScope.threadId ?? '-'}) to target ${normalizedTarget}`,
        );
        return { cancel: true, cancelReason: 'feishu_cross_scope_diffusion_blocked' };
      }
    } else if (sessionScope.kind === 'direct') {
      if (normalizedTarget.startsWith('oc_')) {
        log.warn(
          `message_sending: blocked cross-scope diffusion from direct session ${sessionScope.targetId} to group ${normalizedTarget}`,
        );
        return { cancel: true, cancelReason: 'feishu_cross_scope_diffusion_blocked' };
      }
    }
  }

  // 2. Noise suppression when no active streaming card owns the run
  const hasMedia = Array.isArray(event?.metadata?.mediaUrls) && event.metadata.mediaUrls.length > 0;
  if (!hasMedia && typeof event?.content === 'string') {
    if (isSilentOutboundText(event.content)) {
      log.info(`message_sending: suppressed silent NO_REPLY token (session=${sessionKey ?? '-'})`);
      return { cancel: true, cancelReason: 'feishu_silent_reply_token_suppressed' };
    }
    if (isInternalYieldDiagnosticWarning(event.content)) {
      markRunBackgroundContinuation({ runId, sessionKey });
      log.info(`message_sending: suppressed internal yield diagnostic warning (session=${sessionKey ?? '-'})`);
      return { cancel: true, cancelReason: 'feishu_internal_yield_diagnostic_suppressed' };
    }
    const activeController = resolveActiveController({
      runId,
      sessionKey,
      channelId: 'feishu',
    });
    if (!activeController) {
      if (isBareOpenClawToolSummaryLabel(event.content)) {
        log.debug(`message_sending: suppressed leaked bare tool summary label (session=${sessionKey ?? '-'})`);
        return { cancel: true, cancelReason: 'feishu_non_card_tool_summary_suppressed' };
      }
      if (isBareCoreToolFailureWarning(event.content)) {
        log.info(`message_sending: suppressed bare non-card core tool failure warning (session=${sessionKey ?? '-'})`);
        return { cancel: true, cancelReason: 'feishu_non_card_tool_failure_warning_suppressed' };
      }
    }
  }

  // 3. Record route hint for downstream outbound sendText/sendPayload
  const effectiveAccountId = ctx?.accountId ?? event?.metadata?.accountId ?? sessionScope?.accountId;
  const effectiveThreadId =
    (typeof event?.threadId === 'string' && event.threadId.trim()) || sessionScope?.threadId;
  if (sessionKey && (normalizedTarget || sessionScope?.targetId)) {
    recordOutboundSessionRouteHint({
      accountId: effectiveAccountId,
      targetId: normalizedTarget ?? sessionScope?.targetId,
      sessionKey,
      threadId: effectiveThreadId,
      runId,
      sessionId: resolveSessionIdForKey(sessionKey),
    });
  }

  return undefined;
}

function tryGetLarkRuntime(): Record<string, any> | undefined {
  try {
    return LarkClient.runtime as unknown as Record<string, any>;
  } catch {
    return undefined;
  }
}

function extractAgentIdFromSessionKey(sessionKey?: string | null): string | undefined {
  const match = /^agent:([^:]+):/i.exec((sessionKey ?? '').trim());
  return match?.[1]?.trim() || undefined;
}

const FEEDBACK_TURN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function resolveValidFeedbackTurnId(candidate?: string | null): string {
  const clean = candidate?.trim();
  if (clean && FEEDBACK_TURN_UUID_RE.test(clean)) {
    return clean.toLowerCase();
  }
  return crypto.randomUUID();
}

async function tryDeliverToRestartRecoveryCard(params: {
  cfg: ClawdbotConfig;
  to: string;
  text: string;
  accountId?: string;
  threadId?: string;
  sessionKey?: string;
  runId?: string;
  sessionId?: string;
}): Promise<FeishuSendResult | undefined> {
  const bareChatId = stripFeishuTargetPrefix(params.to);
  if (!bareChatId || !params.text.trim()) return undefined;
  const initialRec = findRestartRecoveryCard({
    sessionKey: params.sessionKey,
    accountId: params.accountId,
    chatId: bareChatId,
    threadId: params.threadId,
  });
  if (!initialRec) return undefined;

  return withRestartRecoveryLock(initialRec, async () => {
    // Re-read inside the lock so we pick up any sequence/sessionId updates from in-flight recovery progress refreshes.
    const rec = findRestartRecoveryCard({
      sessionKey: params.sessionKey ?? initialRec.sessionKey,
      accountId: params.accountId ?? initialRec.accountId,
      chatId: bareChatId,
      threadId: params.threadId ?? initialRec.threadId,
    });
    if (!rec) return undefined;

    const now = Date.now();
    const effectiveAccountId = params.accountId ?? rec.accountId;
    const styledText = optimizeMarkdownStyle(params.text, 1);
    const [safeText] = sanitizeTextSegmentsForCard([styledText]);
    const finalBodyText = safeText || styledText;

    const account = getLarkAccount(params.cfg, effectiveAccountId);
    const resolvedFooter = resolveFooterConfig(
      (rec.resolvedFooter as Record<string, unknown> | undefined) ?? account.config?.footer,
    );
    const effectiveSessionId =
      params.sessionId?.trim() || rec.sessionId || resolveSessionIdForKey(rec.sessionKey);
    const effectiveRunId = params.runId?.trim() || rec.resumedRunId;

    const footerMetrics =
      (await resolveBackgroundFooterMetrics({
        cfg: params.cfg,
        sessionKey: rec.sessionKey,
        runId: effectiveRunId,
        sessionId: effectiveSessionId,
        resolvedFooter,
      })) ?? (effectiveSessionId ? { sessionId: effectiveSessionId } : undefined);

    const progressText = getRestartRecoveryProgressSummary(rec);
    const nextSeq = (Number.isSafeInteger(rec.sequence) ? rec.sequence : 1) + 1;

    let feedbackOpt: { turnId: string; portal?: unknown } | undefined;
    let feedbackPersistBase:
      | {
          turnId: string;
          accountId: string;
          agentId?: string;
          sessionKey: string;
          sessionId?: string;
          runId?: string;
          chatId: string;
          answerMessageId: string;
          answerText: string;
          completedAtMs: number;
          feedbackConfig: ReturnType<typeof resolveBackgroundFeedbackConfig>['config'];
          runtime: Record<string, any> | undefined;
        }
      | undefined;
    const feedbackInfo = resolveBackgroundFeedbackConfig(params.cfg, effectiveAccountId);
    if (feedbackInfo.enabled && rec.cardMessageId) {
      const savedFb = rec.feedback;
      const turnId = resolveValidFeedbackTurnId(savedFb?.turnId);
      const scope = parseFeishuSessionScope(rec.sessionKey);
      const chatType =
        savedFb?.chatType ?? (scope?.kind === 'direct' ? 'p2p' : scope?.kind === 'group' ? 'group' : undefined);
      const promptMessageId =
        savedFb?.sourceMessageId ||
        rec.replyToMessageId ||
        (effectiveRunId ? `restart:${effectiveRunId}` : `restart:${turnId}`);
      const fbAccountId = savedFb?.accountId || feedbackInfo.accountId;
      const fbAgentId = savedFb?.agentId || extractAgentIdFromSessionKey(savedFb?.sessionKey || rec.sessionKey);
      const fbSessionKey = savedFb?.sessionKey || rec.sessionKey;
      const fbSessionId = footerMetrics?.sessionId ?? effectiveSessionId;
      const fbChatId = savedFb?.chatId || rec.chatId;
      const runtime = tryGetLarkRuntime();
      try {
        const registered = registerFeedbackTurn({
          cfg: params.cfg,
          feedbackConfig: feedbackInfo.config,
          runtime,
          turnId,
          channel: 'feishu',
          accountId: fbAccountId,
          agentId: fbAgentId,
          sessionKey: fbSessionKey,
          sessionId: fbSessionId,
          runId: effectiveRunId,
          chatId: fbChatId,
          threadId: savedFb?.threadId ?? rec.threadId,
          promptMessageId,
          requesterOpenId: savedFb?.requesterId,
          chatType,
          promptText: savedFb?.sourceText || '[服务重启自动恢复]',
          eligibleSkills: savedFb?.eligibleSkills,
          status: 'active',
          startedAtMs: savedFb?.startedAt ?? rec.createdAt,
        });
        if (registered) {
          feedbackPersistBase = {
            turnId,
            accountId: fbAccountId,
            agentId: fbAgentId,
            sessionKey: fbSessionKey,
            sessionId: fbSessionId,
            runId: effectiveRunId,
            chatId: fbChatId,
            answerMessageId: rec.cardMessageId,
            answerText: finalBodyText,
            completedAtMs: now,
            feedbackConfig: feedbackInfo.config,
            runtime,
          };
          finalizeFeedbackTurn({
            cfg: params.cfg,
            feedbackConfig: feedbackInfo.config,
            runtime,
            turnId,
            accountId: fbAccountId,
            agentId: fbAgentId,
            sessionKey: fbSessionKey,
            sessionId: fbSessionId,
            runId: effectiveRunId,
            chatId: fbChatId,
            answerMessageId: rec.cardMessageId,
            answerText: finalBodyText,
            status: 'completed',
            completedAtMs: now,
            cardSequence: rec.cardId ? nextSeq : 0,
          });
          feedbackOpt = { turnId, portal: feedbackInfo.config.portal };
        }
      } catch (fbErr) {
        log.warn(`failed to persist restart recovery feedback turn: ${String(fbErr)}`);
      }
    }

    const completeCardData = {
      text: finalBodyText,
      progressText,
      elapsedMs: Math.max(0, now - rec.createdAt),
      showToolUse: false,
      isAborted: false,
      footer: resolvedFooter as any,
      footerMetrics,
      feedback: feedbackOpt,
      disableCharts: !rec.cardId,
    };
    const card = buildCardContent('complete', completeCardData);

    try {
      if (rec.cardId) {
        let finalSeq = nextSeq;
        try {
          await updateCardKitCard({
            cfg: params.cfg,
            cardId: rec.cardId,
            card: toCardKit2(card),
            sequence: nextSeq,
            accountId: effectiveAccountId,
          });
        } catch (chartErr) {
          if (!cardHasChartElements(card)) throw chartErr;
          log.warn(
            `restart recovery card update with charts failed; retrying without charts (cardId=${rec.cardId}): ${String(chartErr)}`,
          );
          finalSeq = nextSeq + 1;
          const fallbackCard = buildCardContent('complete', { ...completeCardData, disableCharts: true });
          await updateCardKitCard({
            cfg: params.cfg,
            cardId: rec.cardId,
            card: toCardKit2(fallbackCard),
            sequence: finalSeq,
            accountId: effectiveAccountId,
          });
          if (feedbackPersistBase) {
            try {
              finalizeFeedbackTurn({
                cfg: params.cfg,
                feedbackConfig: feedbackPersistBase.feedbackConfig,
                runtime: feedbackPersistBase.runtime,
                turnId: feedbackPersistBase.turnId,
                accountId: feedbackPersistBase.accountId,
                agentId: feedbackPersistBase.agentId,
                sessionKey: feedbackPersistBase.sessionKey,
                sessionId: feedbackPersistBase.sessionId,
                runId: feedbackPersistBase.runId,
                chatId: feedbackPersistBase.chatId,
                answerMessageId: feedbackPersistBase.answerMessageId,
                answerText: feedbackPersistBase.answerText,
                status: 'completed',
                completedAtMs: feedbackPersistBase.completedAtMs,
                cardSequence: finalSeq,
              });
            } catch (fbSyncErr) {
              log.warn(`failed to sync fallback cardSequence for restart recovery feedback: ${String(fbSyncErr)}`);
            }
          }
        }
        consumeRestartRecoveryCard(rec);
        log.info(
          `updated restart-interrupted CardKit card in place (cardId=${rec.cardId}, seq=${finalSeq}, chat=${rec.chatId}, thread=${rec.threadId ?? '-'}, hasFeedback=${Boolean(feedbackOpt)}, hasMetrics=${Boolean(footerMetrics?.model)})`,
        );
        return { messageId: rec.cardMessageId ?? rec.cardId, chatId: rec.chatId };
      }
      if (rec.cardMessageId) {
        await updateCardFeishu({
          cfg: params.cfg,
          messageId: rec.cardMessageId,
          card,
          accountId: effectiveAccountId,
        });
        consumeRestartRecoveryCard(rec);
        log.info(
          `updated restart-interrupted IM card in place (messageId=${rec.cardMessageId}, chat=${rec.chatId}, thread=${rec.threadId ?? '-'})`,
        );
        return { messageId: rec.cardMessageId, chatId: rec.chatId };
      }
    } catch (err) {
      consumeRestartRecoveryCard(rec);
      log.warn(
        `failed to update restart-interrupted card in place (cardId=${rec.cardId ?? '-'}, messageId=${rec.cardMessageId ?? '-'}); falling back to in-thread reply: ${String(err)}`,
      );
    }
    return undefined;
  });
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const feishuOutbound: ChannelOutboundAdapter = {
  deliveryMode: 'direct',

  chunker: (text, limit) => LarkClient.runtime.channel.text.chunkMarkdownText(text, limit),

  chunkerMode: 'markdown',

  textChunkLimit: 15000,

  sendText: async ({ cfg, to, text, accountId, replyToId, threadId }) => {
    log.info(`sendText: target=${to}, textLength=${text.length}`);

    if (isSilentOutboundText(text)) {
      log.info(`sendText: suppressing silent NO_REPLY token for target=${to}`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }
    if (isInternalYieldDiagnosticWarning(text)) {
      log.info(`sendText: suppressing internal yield diagnostic warning for target=${to}`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }
    if (isBareOpenClawToolSummaryLabel(text)) {
      log.info(`sendText: suppressing bare OpenClaw tool summary label for target=${to}`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }
    if (isBareCoreToolFailureWarning(text)) {
      log.info(`sendText: suppressing bare core tool failure warning for target=${to}`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }

    // Synthetic targets (e.g. VC meeting-invited) have no real IM peer —
    // drop the send silently so the agent pipeline stays uniform without
    // producing unsolicited DMs. See core/synthetic-target.ts.
    if (isSyntheticTarget(to)) {
      log.debug(`sendText: synthetic target ${to}, dropping outbound IM send`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }

    // Comment thread routing — route replies through Drive comment API
    if (isCommentTarget(to)) {
      log.info(`sendText: detected comment target, routing through Drive comment API`);
      const result = await sendCommentReplyLark({ cfg, to, text, accountId: accountId ?? undefined });
      return { channel: 'feishu', ...result };
    }

    const rawRouteHint = peekOutboundSessionRouteHint({ accountId, targetId: to });
    const explicitThreadStr =
      threadId != null && String(threadId).trim() !== '' ? String(threadId).trim() : undefined;
    const routeHint =
      rawRouteHint && (!explicitThreadStr || !rawRouteHint.threadId || rawRouteHint.threadId === explicitThreadStr)
        ? rawRouteHint
        : undefined;
    const effectiveThreadInput = explicitThreadStr ?? routeHint?.threadId;
    const ctx = resolveFeishuSendContext({ cfg, to, accountId, replyToId, threadId: effectiveThreadInput });
    const finalText = applyOutboundMentions(text, ctx.to);
    const recovered = await tryDeliverToRestartRecoveryCard({
      cfg: ctx.cfg,
      to: ctx.to,
      text: finalText,
      accountId: ctx.accountId,
      threadId: ctx.threadId,
      sessionKey: routeHint?.sessionKey,
      runId: routeHint?.runId,
      sessionId: routeHint?.sessionId,
    });
    if (recovered) {
      return { channel: 'feishu', ...recovered };
    }
    if (
      routeHint?.sessionKey &&
      finalText.trim() &&
      !looksLikeFeishuCardJson(finalText) &&
      !resolveActiveController({
        runId: routeHint.runId,
        sessionKey: routeHint.sessionKey,
        channelId: 'feishu',
      })
    ) {
      const tracked = await deliverBackgroundTaskCard({
        cfg: ctx.cfg,
        to: ctx.to,
        text: finalText,
        accountId: ctx.accountId,
        replyToMessageId: ctx.replyToMessageId,
        replyInThread: ctx.replyInThread,
        threadId: ctx.threadId,
        sessionKey: routeHint.sessionKey,
        sessionId: routeHint.sessionId ?? resolveSessionIdForKey(routeHint.sessionKey),
        runId: routeHint.runId,
        replyKind: routeHint.replyKind,
      });
      if (tracked) {
        return { channel: 'feishu', ...tracked };
      }
    }
    const result = await sendTextLark({ ...ctx, to: ctx.to, text: finalText });
    return { channel: 'feishu', ...result };
  },

  sendMedia: async ({ cfg, to, text, mediaUrl, mediaLocalRoots, accountId, replyToId, threadId }) => {
    log.info(`sendMedia: target=${to}, ` + `hasText=${Boolean(text?.trim())}, mediaUrl=${mediaUrl ?? '(none)'}`);

    // Synthetic targets — drop silently (see sendText for rationale).
    if (isSyntheticTarget(to)) {
      log.debug(`sendMedia: synthetic target ${to}, dropping outbound IM send`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }

    // Comment thread routing — send text (with media URL appended) via Drive comment API
    if (isCommentTarget(to)) {
      log.info(`sendMedia: detected comment target, routing through Drive comment API`);
      const parts: string[] = [];
      if (text?.trim()) parts.push(text.trim());
      if (mediaUrl) parts.push(`📎 ${mediaUrl}`);
      const combinedText = parts.join('\n') || '(media)';
      const result = await sendCommentReplyLark({ cfg, to, text: combinedText, accountId: accountId ?? undefined });
      return { channel: 'feishu', ...result };
    }

    const rawRouteHint = peekOutboundSessionRouteHint({ accountId, targetId: to });
    const explicitThreadStr =
      threadId != null && String(threadId).trim() !== '' ? String(threadId).trim() : undefined;
    const routeHint =
      rawRouteHint && (!explicitThreadStr || !rawRouteHint.threadId || rawRouteHint.threadId === explicitThreadStr)
        ? rawRouteHint
        : undefined;
    const effectiveThreadInput = explicitThreadStr ?? routeHint?.threadId;
    const ctx = resolveFeishuSendContext({ cfg, to, accountId, replyToId, threadId: effectiveThreadInput });
    const suppressText =
      isSilentOutboundText(text) ||
      isInternalYieldDiagnosticWarning(text) ||
      (!mediaUrl && (isBareOpenClawToolSummaryLabel(text) || isBareCoreToolFailureWarning(text)));
    if (!mediaUrl && suppressText) {
      log.info(`sendMedia: suppressing non-user-facing text-only outbound payload for target=${to}`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }
    const effectiveText = suppressText ? '' : text;
    const normalizedCaption = effectiveText ? applyOutboundMentions(effectiveText, ctx.to) : effectiveText;

    // Feishu media messages do not support inline captions — send text first.
    // Capture the result so the no-mediaUrl path can return it without re-sending.
    let captionResult: { messageId: string; chatId: string; warning?: string } | undefined;
    if (normalizedCaption?.trim()) {
      captionResult = await sendTextLark({ ...ctx, to: ctx.to, text: normalizedCaption });
    }

    // No mediaUrl — text-only flow.
    if (!mediaUrl) {
      log.info('sendMedia: no mediaUrl provided, falling back to text-only');
      if (captionResult) {
        // Caption was already sent above; return that result.
        return { channel: 'feishu', ...captionResult };
      }
      // No caption text — send empty/raw text to satisfy the contract.
      const result = await sendTextLark({ ...ctx, to: ctx.to, text: normalizedCaption ?? '' });
      return { channel: 'feishu', ...result };
    }

    const result = await sendMediaLark({ ...ctx, to: ctx.to, mediaUrl, mediaLocalRoots });
    return {
      channel: 'feishu',
      messageId: result.messageId,
      chatId: result.chatId,
      ...(result.warning ? { meta: { warnings: [result.warning] } } : {}),
    };
  },

  sendPayload: async ({ cfg, to, payload, mediaLocalRoots, accountId, replyToId, threadId }) => {
    // Synthetic targets — drop silently (see sendText for rationale).
    if (isSyntheticTarget(to)) {
      log.debug(`sendPayload: synthetic target ${to}, dropping outbound IM send`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }

    const rawRouteHint = peekOutboundSessionRouteHint({ accountId, targetId: to });
    const explicitThreadStr =
      threadId != null && String(threadId).trim() !== '' ? String(threadId).trim() : undefined;
    const routeHint =
      rawRouteHint && (!explicitThreadStr || !rawRouteHint.threadId || rawRouteHint.threadId === explicitThreadStr)
        ? rawRouteHint
        : undefined;
    const effectiveThreadInput = explicitThreadStr ?? routeHint?.threadId;
    const ctx = resolveFeishuSendContext({ cfg, to, accountId, replyToId, threadId: effectiveThreadInput });

    // --- channelData.feishu: card message support ---
    const feishuData = payload.channelData?.feishu as FeishuChannelData | undefined;

    // --- Resolve text + media from payload ---
    const rawText = payload.text ?? '';
    const mediaUrls = payload.mediaUrls?.length ? payload.mediaUrls : payload.mediaUrl ? [payload.mediaUrl] : [];
    const suppressText =
      isSilentOutboundText(rawText) ||
      isInternalYieldDiagnosticWarning(rawText) ||
      (!feishuData?.card &&
        mediaUrls.length === 0 &&
        (isBareOpenClawToolSummaryLabel(rawText) || isBareCoreToolFailureWarning(rawText)));
    const text = suppressText ? '' : rawText;

    log.info(
      `sendPayload: target=${to}, ` +
        `textLength=${rawText.length}, mediaCount=${mediaUrls.length}, ` +
        `hasCard=${Boolean(feishuData?.card)}`,
    );

    if (!feishuData?.card && mediaUrls.length === 0 && suppressText) {
      log.info(`sendPayload: suppressing silent/bare-tool-warning payload for target=${to}`);
      return { channel: 'feishu', messageId: '', chatId: to };
    }

    // --- channelData.feishu.card: card message path ---
    // Feishu card messages are standalone (msg_type="interactive"), so
    // text and media must be sent as separate messages around the card.
    if (feishuData?.card) {
      if (text.trim()) {
        await sendTextLark({ ...ctx, to: ctx.to, text });
      }

      const cardResult = await sendCardLark({ ...ctx, to: ctx.to, card: feishuData.card });

      const warnings: string[] = [];
      for (const mediaUrl of mediaUrls) {
        const mediaResult = await sendMediaLark({ ...ctx, to: ctx.to, mediaUrl, mediaLocalRoots });
        if (mediaResult.warning) {
          warnings.push(mediaResult.warning);
        }
      }

      return {
        channel: 'feishu',
        messageId: cardResult.messageId,
        chatId: cardResult.chatId,
        ...(warnings.length > 0 ? { meta: { warnings } } : {}),
      };
    }

    // --- Standard text + media orchestration (no card) ---

    // No media: text-only
    if (mediaUrls.length === 0) {
      const recovered = await tryDeliverToRestartRecoveryCard({
        cfg: ctx.cfg,
        to: ctx.to,
        text,
        accountId: ctx.accountId,
        threadId: ctx.threadId,
        sessionKey: routeHint?.sessionKey,
        runId: routeHint?.runId,
        sessionId: routeHint?.sessionId,
      });
      if (recovered) {
        return { channel: 'feishu', ...recovered };
      }
      if (
        routeHint?.sessionKey &&
        text.trim() &&
        !looksLikeFeishuCardJson(text) &&
        !resolveActiveController({
          runId: routeHint.runId,
          sessionKey: routeHint.sessionKey,
          channelId: 'feishu',
        })
      ) {
        const tracked = await deliverBackgroundTaskCard({
          cfg: ctx.cfg,
          to: ctx.to,
          text,
          accountId: ctx.accountId,
          replyToMessageId: ctx.replyToMessageId,
          replyInThread: ctx.replyInThread,
          threadId: ctx.threadId,
          sessionKey: routeHint.sessionKey,
          sessionId: routeHint.sessionId ?? resolveSessionIdForKey(routeHint.sessionKey),
          runId: routeHint.runId,
          replyKind: routeHint.replyKind,
        });
        if (tracked) {
          return { channel: 'feishu', ...tracked };
        }
      }
      const result = await sendTextLark({ ...ctx, to: ctx.to, text });
      return { channel: 'feishu', ...result };
    }

    // Has media: send leading text, then loop media URLs
    if (text.trim()) {
      await sendTextLark({ ...ctx, to: ctx.to, text });
    }

    const warnings: string[] = [];
    let lastResult: FeishuSendResult | undefined;
    for (const mediaUrl of mediaUrls) {
      lastResult = await sendMediaLark({ ...ctx, to: ctx.to, mediaUrl, mediaLocalRoots });
      if (lastResult.warning) {
        warnings.push(lastResult.warning);
      }
    }

    return {
      channel: 'feishu',
      ...(lastResult ?? { messageId: '', chatId: '' }),
      ...(warnings.length > 0 ? { meta: { warnings } } : {}),
    };
  },
};
