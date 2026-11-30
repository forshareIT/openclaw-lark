/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Abort trigger detection for the Lark/Feishu channel plugin.
 *
 * Provides a fast-path check to determine whether an inbound message is
 * an abort/stop command *before* it enters the per-chat serial queue.
 *
 * The trigger word list and normalisation logic are copied from the
 * OpenClaw core (`src/auto-reply/reply/abort.ts`) so the plugin can
 * make a lightweight decision without importing the full reply pipeline.
 * The message still flows through `tryFastAbortFromMessage()` for
 * authoritative handling.
 */

import type { FeishuMessageEvent } from '../messaging/types';
import type { InboundQueueLane } from './chat-queue';

// ---------------------------------------------------------------------------
// Trigger word list (synced with OpenClaw core abort.ts)
// ---------------------------------------------------------------------------

const ABORT_TRIGGERS = new Set([
  'stop',
  'esc',
  'abort',
  'wait',
  'exit',
  'interrupt',
  'detente',
  'deten',
  'detén',
  'arrete',
  'arrête',
  '停止',
  'やめて',
  '止めて',
  'रुको',
  'توقف',
  'стоп',
  'остановись',
  'останови',
  'остановить',
  'прекрати',
  'halt',
  'anhalten',
  'aufhören',
  'hoer auf',
  'stopp',
  'pare',
  'stop openclaw',
  'openclaw stop',
  'stop action',
  'stop current action',
  'stop run',
  'stop current run',
  'stop agent',
  'stop the agent',
  "stop don't do anything",
  'stop dont do anything',
  'stop do not do anything',
  'stop doing anything',
  'do not do that',
  'please stop',
  'stop please',
]);

// ---------------------------------------------------------------------------
// Normalisation helpers
// ---------------------------------------------------------------------------

const TRAILING_ABORT_PUNCTUATION_RE = /[.!?…,，。;；:：'"'")\]}]+$/u;

function normalizeAbortTriggerText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/['`]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(TRAILING_ABORT_PUNCTUATION_RE, '')
    .trim();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Exact trigger-word match (same logic as OpenClaw core `isAbortTrigger`). */
export function isAbortTrigger(text: string): boolean {
  if (!text) return false;
  const normalized = normalizeAbortTriggerText(text);
  return ABORT_TRIGGERS.has(normalized);
}

/**
 * Extended abort detection: matches both bare trigger words and the
 * `/stop` command form.  Used by the monitor fast-path.
 */
export function isLikelyAbortText(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim().toLowerCase();
  if (trimmed === '/stop') return true;
  return isAbortTrigger(trimmed);
}

// ---------------------------------------------------------------------------
// Conversation stop-intent (broader than the exact abort triggers)
// ---------------------------------------------------------------------------

/**
 * Conversational "please stop / interrupt this exchange" phrases.
 *
 * Deliberately SEPARATE from {@link ABORT_TRIGGERS} (which is synced word-for-
 * word with OpenClaw core and matched by exact equality, e.g. `/stop`). These
 * are matched by substring so natural phrasings like "中断对话" or "stop
 * talking" are caught. The list is intentionally distinctive to avoid false
 * positives — a false positive only means we skip the deterministic peer-@
 * backstop for that turn (the model can still @ on its own), which is mild.
 */
const STOP_INTENT_PHRASES = [
  // zh — stop / terminate / pause
  '中断',
  '中止',
  '终止',
  '停止',
  '停下',
  '停一下',
  '暂停',
  '打住',
  '停手',
  '收手',
  // zh — "don't keep going / replying"
  '别聊',
  '别说了',
  '别回复',
  '别继续',
  '别再聊',
  '别再说',
  '别吵',
  '别争',
  '不要回复',
  '不要继续',
  '不用回复',
  '不用继续',
  // zh — "wrap up / be quiet"
  '结束对话',
  '结束讨论',
  '结束辩论',
  '到此为止',
  '闭嘴',
  // en
  'stop talking',
  'stop chatting',
  'stop debating',
  'stop the debate',
  'stop the conversation',
  'stop this conversation',
  'stop responding',
  'stop replying',
  'end the conversation',
  'end conversation',
  'end the debate',
  'shut up',
  'be quiet',
  'cut it out',
  'knock it off',
  'wrap it up',
  'stand down',
];

/**
 * Whether an inbound message expresses intent to stop / interrupt the ongoing
 * (bot-to-bot) exchange. Superset of {@link isLikelyAbortText} plus the
 * conversational phrases above.
 *
 * Two consumers: (1) suppress the deterministic peer-@ backstop so a stop
 * acknowledgement doesn't re-wake the peer bot; (2) mute an active bot loop so
 * the in-flight ping-pong drains instead of being re-armed. Substring match —
 * keep the list distinctive (no bare "停"/"stop") to limit false positives;
 * the worst case is a missed forced-@ or a self-healing mute (any normal
 * message lifts it).
 */
export function isConversationStopIntent(text: string): boolean {
  if (!text) return false;
  // Drop bot mention placeholders so "@Bot 中断对话" → "中断对话".
  const normalized = text
    .replace(/@_user_\d+/g, '')
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  if (isLikelyAbortText(normalized)) return true;
  return STOP_INTENT_PHRASES.some((p) => normalized.includes(p));
}

function extractTextFromPostPayload(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const body =
    Array.isArray(record.content_v2) || Array.isArray(record.content)
      ? record
      : ((record.zh_cn ?? record.en_us ?? record.ja_jp ?? Object.values(record).find((v) => v && typeof v === 'object')) as
          | Record<string, unknown>
          | undefined);
  if (!body || typeof body !== 'object') return undefined;
  const rawParagraphs =
    Array.isArray(body.content_v2) && body.content_v2.length > 0
      ? body.content_v2
      : Array.isArray(body.content)
        ? body.content
        : undefined;
  if (!rawParagraphs) return undefined;
  const lines: string[] = [];
  for (const paragraph of rawParagraphs) {
    if (!Array.isArray(paragraph)) continue;
    const parts: string[] = [];
    for (const node of paragraph) {
      if (!node || typeof node !== 'object') continue;
      const elem = node as Record<string, unknown>;
      if (elem.tag === 'at') continue;
      if (typeof elem.text === 'string') {
        parts.push(elem.text);
      }
    }
    const line = parts.join('').replace(/@_user_\d+/g, '').trim();
    if (line) lines.push(line);
  }
  const title = typeof body.title === 'string' ? body.title.replace(/@_user_\d+/g, '').trim() : '';
  const combined = [title, ...lines].filter(Boolean).join('\n').trim();
  return combined || undefined;
}

/**
 * Extract the raw text payload from a Feishu message event.
 *
 * Handles `text` and `post` type messages. Returns `undefined` for
 * other message types or parse failures.
 *
 * In group chats, bot mention placeholders (`@_user_N`) and post `at`
 * nodes are stripped so a message like `@Bot /btw ...` or `@Bot stop`
 * is detected as `/btw ...` or `stop`.
 */
export function extractRawTextFromEvent(event: FeishuMessageEvent): string | undefined {
  if (!event.message) return undefined;
  const msgType = event.message.message_type;
  if (msgType !== 'text' && msgType !== 'post') {
    return undefined;
  }

  try {
    const parsed = JSON.parse(event.message.content);
    if (msgType === 'post') {
      return extractTextFromPostPayload(parsed);
    }
    let text: string | undefined = parsed?.text;
    if (typeof text !== 'string') return undefined;

    // Strip bot mention placeholders (@_user_1, @_user_2, etc.)
    text = text.replace(/@_user_\d+/g, '').trim();

    return text || undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Inbound queue lane classification (aligned with OpenClaw 2026.11 core)
// ---------------------------------------------------------------------------

const BTW_COMMAND_RE = /^\/(?:btw|side)(?:@[^\s:]+)?(?::|\s|$)/i;
const EXPLICIT_STEER_COMMAND_RE = /^\/(?:steer|tell)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i;
const LEADING_SLASH_COMMAND_RE = /^\/([a-z0-9_-]+)(?:@[^\s:]+)?(?::|\s|$)/i;

const CONTROL_LANE_SLASH_COMMANDS = new Set([
  // Active-run control commands (aligned with Telegram active-run control lane)
  'approve',
  'queue',
  'steer',
  'tell',
  'stop',
  // Read-only inspection commands (aligned with Telegram read-only control lane)
  'agents',
  'commands',
  'context',
  'help',
  'id',
  'models',
  'status',
  'subagents',
  'tasks',
  'tools',
  'whoami',
  // Feishu plugin built-in read-only / i18n commands
  'feishu',
  'feishu_help',
  'feishu_doctor',
  'feishu_start',
  'feishu_auth',
  'feishu_onboarding',
]);

/**
 * Matches `/btw` and `/side` side-question commands that run concurrently
 * alongside an active turn without entering the main per-chat serial queue.
 */
export function isBtwCommandText(text: string): boolean {
  if (!text) return false;
  return BTW_COMMAND_RE.test(text.trim());
}

/**
 * Parses `/steer <message>` and `/tell <message>` (matching OpenClaw core's
 * `parseSteerMessage`). Returns the trimmed body (possibly empty) or `null`
 * if the text is not a steer command.
 */
export function parseExplicitSteerBody(text: string): string | null {
  if (!text) return null;
  const match = text.trim().match(EXPLICIT_STEER_COMMAND_RE);
  if (!match) return null;
  return (match[1] ?? '').trim();
}

/**
 * True when text is `/steer <non-empty message>` or `/tell <non-empty message>`.
 */
export function isExplicitSteerWithBody(text: string): boolean {
  const body = parseExplicitSteerBody(text);
  return body !== null && body.length > 0;
}

/**
 * True when text is a control / read-only command or abort trigger that
 * should use the `:control` lane rather than blocking behind an active turn.
 */
export function isControlLaneCommandText(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (isLikelyAbortText(trimmed)) return true;
  const match = trimmed.match(LEADING_SLASH_COMMAND_RE);
  if (!match) return false;
  const command = match[1]?.toLowerCase();
  return Boolean(command && CONTROL_LANE_SLASH_COMMANDS.has(command));
}

/**
 * Resolve which per-chat queue lane an inbound message should use:
 * - `'btw'`: `/btw` / `/side` — runs concurrently on its own `:btw:<msgId>` key.
 * - `'control'`: active-run `/steer <msg>` (only when a main task is active),
 *   bare `/steer`, `/stop` / abort triggers, `/approve`, `/queue`, and read-only
 *   inspection commands (`/status`, `/models`, `/context`, `/help`, etc.) —
 *   bypasses the blocked main turn via `:control`.
 * - `'main'`: normal conversation turns, `/new`, `/reset`, and idle `/steer <msg>`
 *   (when no main task is active, so Core starts a full normal streaming-card turn
 *   on the main lane).
 */
export function resolveInboundQueueLane(params: {
  rawText?: string;
  hasActiveMainTask: boolean;
}): InboundQueueLane {
  const rawText = params.rawText?.trim();
  if (!rawText) return 'main';
  if (isBtwCommandText(rawText)) return 'btw';
  if (isExplicitSteerWithBody(rawText)) {
    return params.hasActiveMainTask ? 'control' : 'main';
  }
  if (isControlLaneCommandText(rawText)) {
    return 'control';
  }
  return 'main';
}
