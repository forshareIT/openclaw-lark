// @ts-nocheck
import * as auth_delivery from './auth-challenge-delivery.js';
import * as model_display_1 from './model-display.js';
import * as promises_1 from 'node:fs/promises';
import * as agent_runtime_1 from '../core/sdk-compat';
import * as reply_runtime_1 from 'openclaw/plugin-sdk/reply-runtime';
import * as api_error_1 from '../core/api-error.js';
import * as lark_logger_1 from '../core/lark-logger.js';
import * as lark_client_1 from '../core/lark-client.js';
import * as shutdown_hooks_1 from '../core/shutdown-hooks.js';
import * as restart_card_recovery_1 from './restart-card-recovery.js';
import * as background_task_card_1 from './background-task-card.js';
import * as send_1 from '../messaging/outbound/send.js';
import * as builder_1 from './builder.js';
import * as chart_elements_1 from './chart-elements.js';
import * as card_error_1 from './card-error.js';
import * as cardkit_1 from './cardkit.js';
import * as flush_controller_1 from './flush-controller.js';
import * as image_resolver_1 from './image-resolver.js';
import * as markdown_style_1 from './markdown-style.js';
import * as tool_use_display_1 from './tool-use-display.js';
import * as tool_use_trace_store_1 from './tool-use-trace-store.js';
import * as reply_dispatcher_types_1 from './reply-dispatcher-types.js';
import * as unavailable_guard_1 from './unavailable-guard.js';
import * as feedback_store_1 from '../feedback/store.js';
import * as completion_content_1 from './completion-content.js';
import * as completion_guard_1 from './completion-guard.js';
import * as auth_challenge_delivery_1 from './auth-challenge-delivery.js';
/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Streaming card controller for the Lark/Feishu channel plugin.
 *
 * Manages the full lifecycle of a streaming CardKit card:
 * idle → creating → streaming → completed / aborted / terminated.
 *
 * Delegates throttling to FlushController and message-unavailable
 * detection to UnavailableGuard.
 */
const log = (0, lark_logger_1.larkLogger)('card/streaming');
const INCOMPLETE_REPLY_TEXT = '本次调查尚未完成，未取得可交付的结论。已停止本轮处理，请稍后重试。';
const NATIVE_HEARTBEAT_MS = 15_000;
const DEFAULT_TRANSPORT_RETRY_DELAYS_MS = [400, 1200];
const MAX_CONSECUTIVE_STREAM_TRANSPORT_FAILURES = 5;
function silentReplyTokenUpper() {
    const raw = typeof reply_runtime_1.SILENT_REPLY_TOKEN === 'string' && reply_runtime_1.SILENT_REPLY_TOKEN.trim()
        ? reply_runtime_1.SILENT_REPLY_TOKEN.trim()
        : 'NO_REPLY';
    return raw.toUpperCase();
}
function isExactSilentReplyToken(value) {
    if (typeof value !== 'string')
        return false;
    const trimmed = value.trim();
    if (!trimmed)
        return false;
    return trimmed.toUpperCase() === silentReplyTokenUpper();
}
function isSilentReplyPrefix(value) {
    if (typeof value !== 'string')
        return false;
    const trimmed = value.trim();
    if (!trimmed)
        return false;
    return silentReplyTokenUpper().startsWith(trimmed.toUpperCase());
}
// Local arrival times survive sanitizing/buffering; never trust a payload timestamp.
const nativeEventReceivedAt = new WeakMap();
function captureNativeEventArrival(event) {
    if (!event || typeof event !== 'object')
        return null;
    let receivedAt = nativeEventReceivedAt.get(event);
    if (receivedAt === undefined) {
        receivedAt = Date.now();
        nativeEventReceivedAt.set(event, receivedAt);
    }
    return receivedAt;
}
function formatProgressDuration(ms) {
    const seconds = Math.floor(Math.max(0, ms) / 1000);
    return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}
const MAX_PROGRESS_ITEMS = 20;
const MAX_PROGRESS_ITEM_CHARS = 2000;
const MAX_PROGRESS_TOTAL_CHARS = 12000;
const PROGRESS_SEPARATOR = '\n\n---\n\n';
const CORRELATION_PENDING_TTL_MS = 30_000;
const MAX_PENDING_RUNS = 128;
const MAX_PENDING_EVENTS_PER_RUN = 32;
const activeControllersByAlias = new Map();
const controllerByRunId = new Map();
const controllersByToolCallId = new Map();
const pendingEventsByRunId = new Map();
const observedRunStartedAt = new Map();
const OBSERVED_RUN_TTL_MS = 10 * 60 * 1000;
// Stamp on receipt, before asynchronous card IO can delay a prior attempt.
const nativeEventAttempts = new WeakMap();
const retiredRunIds = new Map();
const silentRunIds = new Map();
const SILENT_RUN_TTL_MS = 60 * 60 * 1000;
const retiredToolCallIds = new Map();
function normalizeSessionKey(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function normalizeCorrelationId(value) {
    return typeof value === 'string' ? value.trim() : '';
}
function extractToolCallId(event) {
    const data = event?.data && typeof event.data === 'object' ? event.data : {};
    return normalizeCorrelationId(data.toolCallId) || normalizeCorrelationId(data.itemId);
}
function pruneCorrelationRegistry() {
    const now = Date.now();
    for (const [runId, expiresAt] of silentRunIds) {
        if (expiresAt <= now)
            silentRunIds.delete(runId);
    }
    while (silentRunIds.size > MAX_PENDING_RUNS)
        silentRunIds.delete(silentRunIds.keys().next().value);
    for (const [runId, expiresAt] of retiredRunIds) {
        if (expiresAt <= now)
            retiredRunIds.delete(runId);
    }
    for (const [toolCallId, expiresAt] of retiredToolCallIds) {
        if (expiresAt <= now)
            retiredToolCallIds.delete(toolCallId);
    }
    for (const [runId, pending] of pendingEventsByRunId) {
        if (pending.expiresAt <= now)
            pendingEventsByRunId.delete(runId);
    }
    for (const [runId, entry] of observedRunStartedAt) {
        if (entry.expiresAt <= now)
            observedRunStartedAt.delete(runId);
    }
    while (observedRunStartedAt.size > MAX_PENDING_RUNS * 4)
        observedRunStartedAt.delete(observedRunStartedAt.keys().next().value);
    if (pendingEventsByRunId.size <= MAX_PENDING_RUNS)
        return;
    const overflow = pendingEventsByRunId.size - MAX_PENDING_RUNS;
    const oldest = [...pendingEventsByRunId.entries()]
        .sort((left, right) => left[1].createdAt - right[1].createdAt)
        .slice(0, overflow);
    for (const [runId] of oldest)
        pendingEventsByRunId.delete(runId);
}
function registerControllerAlias(controller, value) {
    const alias = normalizeSessionKey(value);
    if (!alias)
        return;
    controller.sessionAliases.add(alias);
    const active = activeControllersByAlias.get(alias) ?? new Set();
    active.add(controller);
    activeControllersByAlias.set(alias, active);
}
function registerControllerToolCall(controller, value) {
    const toolCallId = normalizeCorrelationId(value);
    if (!toolCallId || retiredToolCallIds.has(toolCallId))
        return false;
    controller.toolCallIds.add(toolCallId);
    const active = controllersByToolCallId.get(toolCallId) ?? new Set();
    active.add(controller);
    controllersByToolCallId.set(toolCallId, active);
    return active.size === 1;
}
function sanitizeBufferedAgentEvent(event) {
    const input = event?.data && typeof event.data === 'object' ? event.data : {};
    const data = {};
    for (const key of ['phase', 'kind', 'name', 'toolCallId', 'itemId', 'status', 'isError', 'durationMs', 'exitCode', 'cwd', 'agentId', 'sessionId', 'model', 'provider', 'inputTokens', 'outputTokens', 'cacheRead', 'cacheWrite', 'promptTokens', 'contextTokens', 'threadId', 'turnId']) {
        const value = input[key];
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            data[key] = value;
        }
    }
    if (typeof input.progressText === 'string') {
        data.progressText = input.progressText.slice(0, MAX_PROGRESS_ITEM_CHARS);
    }
    // Plan text/explanations may expose internal details. Retain counts only.
    if (Array.isArray(input.steps)) {
        const steps = input.steps.slice(0, 100);
        data.planTotal = steps.length;
        data.planCompleted = steps.filter((step) => step?.status === 'completed').length;
    }
    for (const key of ['planTotal', 'planCompleted']) {
        if (Number.isInteger(input[key]) && input[key] >= 0 && input[key] <= 100)
            data[key] = input[key];
    }
    if (input.args !== undefined) {
        data.args = (0, tool_use_trace_store_1.sanitizeTraceValue)(input.args, 0, { source: 'params' });
    }
    if (event?.source === 'hook' && event?.stream === 'tool' && input.phase === 'result') {
        const challenge = auth_delivery.extractAuthorizationChallenge(input.name, input.authorizationChallenge || input.result);
        if (challenge) data.authorizationChallenge = challenge;
    }
    if (input.result !== undefined) {
        data.result = (0, tool_use_trace_store_1.sanitizeTraceValue)(input.result, 0, { source: 'result' });
    }
    if (input.meta !== undefined) {
        data.meta = (0, tool_use_trace_store_1.sanitizeTraceValue)(input.meta);
    }
    if (typeof input.error === 'string') {
        data.error = input.error.slice(0, 800);
    }
    const sanitized = {
        runId: normalizeCorrelationId(event?.runId) || undefined,
        sessionKey: normalizeSessionKey(event?.sessionKey) || undefined,
        stream: event?.stream,
        source: event?.source,
        data,
    };
    nativeEventReceivedAt.set(sanitized, captureNativeEventArrival(event));
    return sanitized;
}
/** Extract scalar metadata before it enters any event buffer. */
function routeLlmMetricsToActiveController(phase, event, ctx) {
    if (ignoreSilentRun({ ...event, trigger: ctx?.trigger ?? event?.trigger, silentExpected: ctx?.silentExpected ?? event?.silentExpected }))
        return false;
    const runId = normalizeCorrelationId(event?.runId);
    const sessionId = normalizeCorrelationId(event?.sessionId);
    if (!runId || !sessionId || !ctx?.agentId ||
        (ctx.runId && runId !== ctx.runId) || (ctx.sessionId && sessionId !== ctx.sessionId))
        return false;
    const data = { phase, agentId: ctx.agentId, sessionId };
    for (const key of ['model', 'provider']) {
        const value = event?.[key];
        if (typeof value === 'string' && value.trim() && value.length <= 256)
            data[key] = value.trim();
    }
    const fields = { inputTokens: 'input', outputTokens: 'output', cacheRead: 'cacheRead', cacheWrite: 'cacheWrite' };
    if (phase === 'output') {
        for (const [key, source] of Object.entries(fields)) {
            const value = event?.usage?.[source];
            if (Number.isSafeInteger(value) && value >= 0)
                data[key] = value;
        }
    }
    // A model's budget is not measured current-context consumption. In
    // particular never interpret aggregate attempt usage as context fullness.
    return routeCorrelatedAgentEvent({runId, sessionKey: ctx.sessionKey, stream: 'metrics', source: 'hook', data});
}
function sanitizeTerminalError(value) {
    let text = value instanceof Error ? value.message : typeof value === 'string' ? value : String(value ?? '');
    text = text
        .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/([?&](?:ak|token|key|secret)=)[^&\s]+/gi, '$1[redacted]')
        .replace(/("(?:access_token|refresh_token|api_key|appSecret|token)"\s*:\s*")[^"]+(")/gi, '$1[redacted]$2')
        .replace(/,\s*url:\s*\S+/gi, '')
        .replace(/https?:\/\/\S+/gi, '[internal endpoint]')
        .replace(/(?:\/[A-Za-z0-9._-]+){3,}/g, '[internal path]')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text)
        return 'The agent run failed before producing a final response.';
    return text.length > 800 ? `${text.slice(0, 799)}…` : text;
}
function summarizeTransientAttemptError(value) {
    const raw = typeof value === 'string' ? value : sanitizeTerminalError(value);
    const lower = raw.toLowerCase();
    if (/\b429\b|rate[_ -]?limit|too many requests|quota|限流/.test(lower))
        return '触发限流（429）';
    if (/\b504\b|timed? ?out|etimedout|timeout|超时/.test(lower))
        return '请求超时';
    if (/\b50[023]\b|bad gateway|service unavailable|overloaded|upstream|econnreset|econnrefused|socket|network|disconnected|terminated|fetch failed/.test(lower))
        return '上游服务暂不可用';
    if (/context[_ -]?length|too many tokens|maximum context|上下文/.test(lower))
        return '上下文超限';
    return '上游请求异常';
}
function isReplacementRunStartEvent(event) {
    const data = event?.data;
    if (!data || typeof data !== 'object')
        return false;
    if (event.stream === 'metrics' && event.source === 'hook' && data.phase === 'input')
        return true;
    if (event.stream === 'lifecycle' && data.phase === 'start')
        return true;
    if (event.stream === 'codex_app_server.usage' && data.phase === 'last_request')
        return true;
    return false;
}
function bufferAgentEvent(event) {
    const runId = normalizeCorrelationId(event?.runId);
    if (!runId || retiredRunIds.has(runId))
        return;
    pruneCorrelationRegistry();
    const now = Date.now();
    const pending = pendingEventsByRunId.get(runId) ?? {
        createdAt: now,
        expiresAt: now + CORRELATION_PENDING_TTL_MS,
        events: [],
    };
    if (pending.events.length >= MAX_PENDING_EVENTS_PER_RUN) {
        pending.events.shift();
    }
    pending.events.push(sanitizeBufferedAgentEvent(event));
    pending.expiresAt = now + CORRELATION_PENDING_TTL_MS;
    pendingEventsByRunId.set(runId, pending);
    pruneCorrelationRegistry();
}
function replayPendingEvents(controller, runId) {
    const pending = pendingEventsByRunId.get(runId);
    if (!pending)
        return;
    pendingEventsByRunId.delete(runId);
    for (const event of pending.events) {
        registerControllerAlias(controller, event.sessionKey);
        registerControllerToolCall(controller, extractToolCallId(event));
        controller.enqueueAgentEvent(event);
    }
}
function bindControllerRun(controller, value, observedSessionKey) {
    const runId = normalizeCorrelationId(value);
    if (!runId)
        return true;
    pruneCorrelationRegistry();
    if (retiredRunIds.has(runId))
        return false;
    const owner = controllerByRunId.get(runId);
    if (owner && owner !== controller)
        return false;
    if (controller.agentRunId && controller.agentRunId !== runId)
        return false;
    controller.agentRunId = runId;
    controllerByRunId.set(runId, controller);
    registerControllerAlias(controller, observedSessionKey);
    replayPendingEvents(controller, runId);
    return true;
}
function registerActiveController(controller) {
    registerControllerAlias(controller, controller.deps.sessionKey);
}
function detachControllerAliases(controller) {
    for (const alias of controller.sessionAliases) {
        const active = activeControllersByAlias.get(alias);
        active?.delete(controller);
        if (active?.size === 0)
            activeControllersByAlias.delete(alias);
    }
    controller.sessionAliases.clear();
}
function unregisterActiveController(controller) {
    const expiresAt = Date.now() + CORRELATION_PENDING_TTL_MS;
    for (const alias of controller.sessionAliases) {
        const active = activeControllersByAlias.get(alias);
        active?.delete(controller);
        if (active?.size === 0)
            activeControllersByAlias.delete(alias);
    }
    if (controller.agentRunId) {
        if (controllerByRunId.get(controller.agentRunId) === controller) {
            controllerByRunId.delete(controller.agentRunId);
        }
        pendingEventsByRunId.delete(controller.agentRunId);
        retiredRunIds.set(controller.agentRunId, expiresAt);
    }
    for (const toolCallId of controller.toolCallIds) {
        const active = controllersByToolCallId.get(toolCallId);
        active?.delete(controller);
        if (active?.size === 0)
            controllersByToolCallId.delete(toolCallId);
        retiredToolCallIds.set(toolCallId, expiresAt);
    }
    controller.sessionAliases.clear();
    controller.toolCallIds.clear();
    pruneCorrelationRegistry();
}
function resolveUniqueToolCallController(toolCallId) {
    if (!toolCallId || retiredToolCallIds.has(toolCallId))
        return undefined;
    const active = controllersByToolCallId.get(toolCallId);
    if (!active || active.size !== 1)
        return undefined;
    return active.values().next().value;
}
function resolveUniqueAliasController(alias, runId) {
    if (!alias)
        return undefined;
    const active = activeControllersByAlias.get(alias);
    if (!active)
        return undefined;
    const runFirstSeenAt = runId ? observedRunStartedAt.get(runId)?.startedAt : undefined;
    const candidates = [...active].filter((controller) => {
        if (controller.agentRunId && runId && controller.agentRunId !== runId)
            return false;
        // Never alias-bind an unbound controller to a run that was already
        // observed active before this controller was constructed (for example,
        // a non-card /steer follow-up draining concurrently with a newly queued
        // normal message on the same sessionKey).
        if (!controller.agentRunId && runFirstSeenAt !== undefined && runFirstSeenAt < controller.dispatchStartTime) {
            return false;
        }
        return true;
    });
    return candidates.length === 1 ? candidates[0] : undefined;
}
function ignoreSilentRun(input) {
    pruneCorrelationRegistry();
    const runId = normalizeCorrelationId(input?.runId);
    const silent = input?.trigger === 'memory' || input?.silentExpected === true;
    if (silent && runId) {
        pendingEventsByRunId.delete(runId);
        silentRunIds.set(runId, Date.now() + SILENT_RUN_TTL_MS);
        if (silentRunIds.size > MAX_PENDING_RUNS)
            silentRunIds.delete(silentRunIds.keys().next().value);
    }
    return silent || Boolean(runId && (silentRunIds.has(runId) || retiredRunIds.has(runId)));
}
function observeRunFirstSeen(runId, startedAt) {
    if (!runId || observedRunStartedAt.has(runId))
        return;
    const timestamp = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : Date.now();
    observedRunStartedAt.set(runId, {
        startedAt: timestamp,
        expiresAt: timestamp + OBSERVED_RUN_TTL_MS,
    });
}
function routeCorrelatedAgentEvent(input) {
    if (ignoreSilentRun(input))
        return false;
    pruneCorrelationRegistry();
    const event = sanitizeBufferedAgentEvent(input);
    const runId = normalizeCorrelationId(event.runId);
    observeRunFirstSeen(runId, captureNativeEventArrival(event));
    const alias = normalizeSessionKey(event.sessionKey);
    const toolCallId = extractToolCallId(event);
    let controller = runId ? controllerByRunId.get(runId) : undefined;
    controller ??= resolveUniqueToolCallController(toolCallId);
    controller ??= resolveUniqueAliasController(alias, runId);
    // Rotate an active controller to a fallback/retry run across both embedded Pi
    // (hook metrics/input) and @openclaw/codex (lifecycle:start / codex_app_server.usage,
    // which never emit llm_input). Stale retired runIds and cross-session events remain blocked.
    if (!controller && runId && isReplacementRunStartEvent(event)) {
        const previous = resolveUniqueAliasController(alias);
        if (previous?.canBeginReplacementRun(event)) {
            const oldRunId = previous.agentRunId;
            controllerByRunId.delete(oldRunId);
            pendingEventsByRunId.delete(oldRunId);
            retiredRunIds.set(oldRunId, Date.now() + CORRELATION_PENDING_TTL_MS);
            previous.agentRunId = null;
            previous.prepareForReplacementRun(oldRunId, runId, event);
            controller = previous;
        }
    }
    if (!controller) {
        if (runId)
            bufferAgentEvent(event);
        return false;
    }
    if (['metrics', 'codex_app_server.usage'].includes(event.stream) && event.data.agentId !== controller.deps.agentId)
        return false;
    if (!bindControllerRun(controller, runId, alias)) {
        if (runId)
            bufferAgentEvent(event);
        return false;
    }
    registerControllerAlias(controller, alias);
    registerControllerToolCall(controller, toolCallId);
    controller.enqueueAgentEvent(event);
    return true;
}
/** Resolve a hook to exactly one live card; a run never crosses owners. */
function resolveActiveController(input) {
    if (ignoreSilentRun(input))
        return undefined;
    pruneCorrelationRegistry();
    const runId = normalizeCorrelationId(input?.runId);
    const alias = normalizeSessionKey(input?.sessionKey);
    if (runId && retiredRunIds.has(runId))
        return undefined;
    observeRunFirstSeen(runId);
    const controller = (runId ? controllerByRunId.get(runId) : undefined)
        ?? resolveUniqueAliasController(alias, runId);
    if (!controller || controller.isTerminalPhase || controller.isDeliverySuppressed)
        return undefined;
    if ((input.agentId && input.agentId !== controller.deps.agentId)
        || (input.channelId && input.channelId !== 'feishu'))
        return undefined;
    if (!bindControllerRun(controller, runId, alias))
        return undefined;
    return controller;
}
function isCommentaryTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    if (block.phase === 'commentary')
        return true;
    const sig = block.textSignature;
    if (sig && typeof sig === 'object') {
        return sig.phase === 'commentary';
    }
    if (typeof sig === 'string') {
        const trimmed = sig.trim();
        if (trimmed === 'commentary')
            return true;
        if (trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object' && parsed.phase === 'commentary')
                    return true;
            }
            catch {
                // Ignore non-JSON opaque text signatures.
            }
        }
    }
    return false;
}
function extractAssistantVisibleTextBlocks(message, { skipCommentary = false } = {}) {
    if (!message || typeof message !== 'object' || message.role !== 'assistant')
        return null;
    if (message.stopReason === 'error' || message.stopReason === 'aborted')
        return null;
    if (!Array.isArray(message.content) || message.content.length === 0)
        return null;
    const textParts = [];
    for (const block of message.content) {
        if (!block || typeof block !== 'object' || block.type !== 'text')
            continue;
        if (skipCommentary && isCommentaryTextBlock(block))
            return null;
        if (typeof block.text === 'string' && block.text.trim()) {
            textParts.push(block.text.trim());
        }
    }
    if (textParts.length === 0)
        return null;
    const combined = textParts.join('\n\n');
    const split = (0, builder_1.splitReasoningText)(combined);
    const cleaned = (split.answerText ?? (0, builder_1.stripReasoningTags)(combined)).trim();
    return cleaned || null;
}
function extractPreToolProgressFromAssistantMessage(message) {
    if (!message || typeof message !== 'object' || message.role !== 'assistant')
        return null;
    if (message.stopReason === 'error' || message.stopReason === 'aborted')
        return null;
    if (!Array.isArray(message.content) || message.content.length === 0)
        return null;
    const hasToolCall = message.content.some((block) => block && typeof block === 'object' &&
        (block.type === 'toolCall' || block.type === 'tool_use' || block.type === 'tool-call'));
    if (!hasToolCall)
        return null;
    const cleaned = extractAssistantVisibleTextBlocks(message, { skipCommentary: true });
    if (!cleaned || isExactSilentReplyToken(cleaned))
        return null;
    return cleaned;
}
/**
 * Read-only synchronous observer for OpenClaw's `before_message_write` hook.
 *
 * When `before_agent_finalize` (completionGuard) is registered, OpenClaw >= 2026.11
 * sets `deferBlockReplyDelivery = true` and holds back non-commentary `onPartialReply`
 * / `onBlockReply` events until end-of-run, where earlier pre-tool turns are discarded
 * as superseded. Observing `before_message_write` on assistant messages that carry BOTH
 * visible text (without `phase: "commentary"`) AND a tool-call block lets Google/Chat
 * models stream live progress into the Feishu card and preserve it in collapsed
 * `过程更新`, without ever capturing final answers or rejected candidates and without
 * mutating the persisted message.
 *
 * It also observes terminal assistant messages whose sole visible text is exact
 * `NO_REPLY`, so an already-created streaming placeholder card can close gently
 * instead of rendering an error fallback when the model deliberately chose silence.
 */
function routePreToolAssistantMessageToActiveController(event, ctx) {
    if (ignoreSilentRun({
        ...event,
        trigger: ctx?.trigger ?? event?.trigger,
        silentExpected: ctx?.silentExpected ?? event?.silentExpected,
    }))
        return;
    const message = event?.message;
    const text = extractPreToolProgressFromAssistantMessage(message);
    const hasToolCall = Array.isArray(message?.content) && message.content.some((block) => block && typeof block === 'object' &&
        (block.type === 'toolCall' || block.type === 'tool_use' || block.type === 'tool-call'));
    const terminalText = !hasToolCall ? extractAssistantVisibleTextBlocks(message) : null;
    const isTerminalSilentReply = Boolean(terminalText && isExactSilentReplyToken(terminalText));
    if (!text && !isTerminalSilentReply && !hasToolCall && !terminalText)
        return;
    const controller = resolveActiveController({
        runId: ctx?.runId ?? event?.runId,
        sessionKey: ctx?.sessionKey ?? event?.sessionKey,
        agentId: ctx?.agentId,
        channelId: ctx?.channelId,
        trigger: ctx?.trigger,
        silentExpected: ctx?.silentExpected,
    });
    if (!controller)
        return;
    if (isTerminalSilentReply) {
        controller.noteDeliberateSilentReply('before_message_write');
        return;
    }
    if (hasToolCall || terminalText) {
        controller.clearDeliberateSilentReply();
    }
    if (text) {
        controller.enqueuePreToolAssistantProgress(text);
    }
}
/** Route sanitized host agent events to exactly one active card. */
function routeAgentEventToActiveController(event) {
    return routeCorrelatedAgentEvent({ ...event, source: 'public' });
}
/** Route an attempt failure; the outer dispatcher alone owns final failure. */
async function routeAgentEndToActiveController(input) {
    if (ignoreSilentRun(input))
        return false;
    const event = {
        runId: input?.runId,
        sessionKey: input?.sessionKey,
        stream: 'error',
        source: 'hook',
        data: {
            phase: 'end',
            status: 'failed',
            isError: true,
            error: sanitizeTerminalError(input?.error),
        },
    };
    pruneCorrelationRegistry();
    const sanitized = sanitizeBufferedAgentEvent(event);
    const runId = normalizeCorrelationId(sanitized.runId);
    observeRunFirstSeen(runId, captureNativeEventArrival(sanitized));
    const alias = normalizeSessionKey(sanitized.sessionKey);
    let controller = runId ? controllerByRunId.get(runId) : undefined;
    controller ??= resolveUniqueAliasController(alias, runId);
    if (!controller) {
        if (runId)
            bufferAgentEvent(sanitized);
        return false;
    }
    if (!bindControllerRun(controller, runId, alias)) {
        if (runId)
            bufferAgentEvent(sanitized);
        return false;
    }
    registerControllerAlias(controller, alias);
    await controller.enqueueAgentEvent(sanitized);
    return true;
}
/** Route global before/after tool hooks through the same run owner registry. */
function routeToolHookToActiveController(phase, event, ctx) {
    if (ignoreSilentRun({ ...event, runId: event?.runId ?? ctx?.runId, trigger: ctx?.trigger ?? event?.trigger, silentExpected: ctx?.silentExpected ?? event?.silentExpected }))
        return false;
    return routeCorrelatedAgentEvent({
        runId: event?.runId ?? ctx?.runId,
        sessionKey: ctx?.sessionKey,
        stream: 'tool',
        source: 'hook',
        data: {
            phase,
            name: event?.toolName,
            args: event?.params,
            toolCallId: event?.toolCallId ?? ctx?.toolCallId,
            result: event?.result,
            error: event?.error,
            durationMs: event?.durationMs,
            status: event?.error ? 'failed' : phase === 'result' ? 'success' : undefined,
            isError: Boolean(event?.error),
        },
    });
}
function _registerActiveControllerForTesting(controller) {
    registerActiveController(controller);
}
function _unregisterActiveControllerForTesting(controller) {
    unregisterActiveController(controller);
}
function _bindControllerRunForTesting(controller, runId, observedSessionKey) {
    return bindControllerRun(controller, runId, observedSessionKey);
}
function _resetActiveControllerRegistryForTesting() {
    activeControllersByAlias.clear();
    controllerByRunId.clear();
    controllersByToolCallId.clear();
    pendingEventsByRunId.clear();
    observedRunStartedAt.clear();
    retiredRunIds.clear();
    silentRunIds.clear();
    retiredToolCallIds.clear();
}
// ---------------------------------------------------------------------------
// StreamingCardController
// ---------------------------------------------------------------------------
class StreamingCardController {
    // ---- Explicit state machine ----
    phase = 'idle';
    authorizationChallenges = new Map();
    // ---- Structured state ----
    cardKit = {
        cardKitCardId: null,
        originalCardKitCardId: null,
        cardKitSequence: 0,
        cardMessageId: null,
        streamingModeClosed: false,
    };
    consecutiveStreamTransportFailures = 0;
    text = {
        accumulatedText: '',
        completedText: '',
        streamingPrefix: '',
        lastPartialText: '',
        lastFlushedText: '',
    };
    progress = {
        completedText: '',
        itemOrder: [],
        itemsById: new Map(),
        nextLegacyId: 1,
    };
    reasoning = {
        accumulatedReasoningText: '',
        reasoningStartTime: null,
        reasoningElapsedMs: 0,
        isReasoningPhase: false,
    };
    toolUse = {
        startedAt: null,
        elapsedMs: 0,
        isActive: false,
    };
    // ---- Sub-controllers ----
    flush;
    guard;
    imageResolver;
    // ---- Lifecycle ----
    createEpoch = 0;
    _terminalReason = null;
    deliverySuppressed = false;
    dispatchFullyComplete = false;
    cardCreationPromise = null;
    disposeShutdownHook = null;
    dispatchStartTime = Date.now();
    agentRunId = null;
    agentSessionId = null;
    sessionAliases = new Set();
    toolCallIds = new Set();
    agentEventChain = Promise.resolve();
    toolTraceKey = null;
    feedbackDraftQueued = false;
    feedbackDraftPersisted = false;
    feedbackFinalQueued = false;
    completionGuard;
    completionGuardStatus = 'accepted';
    backgroundPendingInfo = null;
    deliberateSilentReply = false;
    pendingFinalChunks = [];
    pendingBlockMediaChunks = [];
    pendingBufferedMediaUrls = [];
    pendingPreToolProgressText = '';
    sawNativePreambleInAttempt = false;
    mediaDeliverySummary = '';
    nativeStatus = '';
    activeNativeTools = new Set();
    terminalNativeTools = new Set();
    nativePublicToolFamilies = new Set();
    nativeToolOrigins = new Map();
    runFooterMetrics = null;
    nativeFooterMetrics = null;
    nativeFooterAttemptKey = null;
    retiredNativeFooterAttempts = new Set();
    nativeRunStartedAt = null;
    nativeLastActivityAt = null;
    nativeRunEnded = false;
    nativeAttemptEpoch = 0;
    nativeToolAttemptEpochs = new Map();
    nativeAttemptEnded = false;
    pendingNativeAttemptError = null;
    lastAttemptResetRunId = null;
    previousAttemptModel = null;
    previousAttemptModelDisplay = null;
    pendingFallbackNoticeEpoch = null;
    announcedFallbackModelForEpoch = null;
    fallbackSwitchCount = 0;
    nativeHeartbeatTimer = null;
    nativeHeartbeatInFlight = false;
    lastFlushedNativeStatus = null;
    queuedFollowupWaiting = false;
    queuedFollowupActivated = false;
    queuedFollowupNoticeOnly = false;
    // ---- Injected dependencies ----
    deps;
    elapsed() {
        return Date.now() - this.dispatchStartTime;
    }
    needsFooterMetrics() {
        const footer = this.deps.resolvedFooter;
        return footer.tokens || footer.cache || footer.context || footer.model || footer.sessionId;
    }
    observeFooterMetrics(event) {
        const data = event?.data;
        if (this.isTerminalPhase || !data || !['metrics', 'codex_app_server.usage'].includes(event.stream) || !event.runId || event.runId !== this.agentRunId ||
            data.agentId !== this.deps.agentId || !data.sessionId ||
            (this.agentSessionId && this.agentSessionId !== data.sessionId))
            return;
        if (event.stream === 'codex_app_server.usage') {
            const attemptKey = `${data.threadId}:${data.turnId}`;
            if (this.retiredNativeFooterAttempts.has(attemptKey) || data.phase !== 'last_request' || !data.threadId || !data.turnId ||
                !['promptTokens', 'inputTokens', 'cacheRead', 'outputTokens'].every((key) =>
                    Number.isSafeInteger(data[key]) && data[key] >= 0) ||
                data.inputTokens + data.cacheRead !== data.promptTokens)
                return;
            this.nativeFooterAttemptKey = attemptKey;
            this.nativeFooterMetrics = {
                sessionId: data.sessionId,
                model: data.model,
                inputTokens: data.inputTokens,
                outputTokens: data.outputTokens,
                cacheRead: data.cacheRead,
                promptTokens: data.promptTokens,
                usageScope: 'last_request',
                ...(Number.isSafeInteger(data.contextTokens) && data.contextTokens > 0
                    ? { contextTokens: data.contextTokens } : {}),
            };
            this.agentSessionId = data.sessionId;
            (0, background_task_card_1.recordSessionKeyIdentity)(this.deps.sessionKey, data.sessionId);
            return;
        }
        if (!['input', 'output'].includes(data.phase))
            return;
        if (data.phase === 'input') {
            if (this.nativeFooterAttemptKey) {
                this.retiredNativeFooterAttempts.add(this.nativeFooterAttemptKey);
                if (this.retiredNativeFooterAttempts.size > 64)
                    this.retiredNativeFooterAttempts.delete(this.retiredNativeFooterAttempts.values().next().value);
            }
            this.nativeFooterAttemptKey = null;
            this.nativeFooterMetrics = null;
        }
        const metrics = { sessionId: data.sessionId };
        if (typeof data.model === 'string' && data.model.trim()) {
            const model = data.model.trim();
            metrics.model = typeof data.provider === 'string' && data.provider.trim() && !model.startsWith(`${data.provider.trim()}/`)
                ? `${data.provider.trim()}/${model}` : model;
        }
        if (data.phase === 'output') {
            for (const key of ['inputTokens', 'outputTokens', 'cacheRead', 'cacheWrite']) {
                const value = data[key];
                if (Number.isSafeInteger(value) && value >= 0)
                    metrics[key] = value;
            }
        }
        // Each input begins a new attempt; previous attempt usage must not
        // survive a fallback/retry that has not reported its own usage yet.
        this.runFooterMetrics = metrics;
        this.agentSessionId = data.sessionId;
        (0, background_task_card_1.recordSessionKeyIdentity)(this.deps.sessionKey, data.sessionId);
    }
    resolveNativeToolAttempt(toolCallId) {
        const key = normalizeCorrelationId(toolCallId);
        if (!key)
            return this.nativeAttemptEpoch;
        const existing = this.nativeToolAttemptEpochs.get(key);
        if (existing !== undefined)
            return existing;
        this.nativeToolAttemptEpochs.set(key, this.nativeAttemptEpoch);
        if (this.nativeToolAttemptEpochs.size > 512)
            this.nativeToolAttemptEpochs.delete(this.nativeToolAttemptEpochs.keys().next().value);
        return this.nativeAttemptEpoch;
    }
    currentObservedModel() {
        const raw = this.runFooterMetrics?.model ?? this.nativeFooterMetrics?.model;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    }
    resolveDisplayModelName(model, nativeCodex = false) {
        if (typeof model !== 'string' || !model.trim())
            return null;
        const trimmed = model.trim();
        return (0, model_display_1.resolveModelDisplay)(this.deps.cfg, trimmed, { nativeCodex }) ?? trimmed;
    }
    currentObservedModelDisplay() {
        const raw = this.currentObservedModel();
        if (!raw)
            return null;
        const nativeCodex = !this.runFooterMetrics && Boolean(this.nativeFooterMetrics);
        return this.resolveDisplayModelName(raw, nativeCodex);
    }
    beginFreshAttemptState(runId) {
        this.nativeAttemptEpoch += 1;
        this.lastAttemptResetRunId = runId ?? null;
        this.nativeAttemptEnded = false;
        this.pendingNativeAttemptError = null;
        this.nativeRunEnded = false;
        this.activeNativeTools.clear();
        this.nativeToolOrigins.clear();
        this.nativePublicToolFamilies.clear();
        // Failed-attempt text is never a candidate for the next attempt.
        // Keep the observed tool timeline and commentary history intact.
        this.pendingFinalChunks = [];
        this.pendingBlockMediaChunks = [];
        this.pendingBufferedMediaUrls = [];
        this.pendingPreToolProgressText = '';
        this.sawNativePreambleInAttempt = false;
        this.text.accumulatedText = '';
        this.text.completedText = '';
        this.text.streamingPrefix = '';
        this.text.lastPartialText = '';
        (0, tool_use_trace_store_1.beginToolUseTraceAttempt)(this.toolTraceKey, runId, this.nativeAttemptEpoch);
        this.completionGuard.beginAttempt({ runId });
        this.completionGuardStatus = 'accepted';
        this.backgroundPendingInfo = null;
        this.deliberateSilentReply = false;
    }
    prepareForReplacementRun(_oldRunId, newRunId, _event) {
        this.previousAttemptModel = this.currentObservedModel();
        this.previousAttemptModelDisplay = this.currentObservedModelDisplay();
        this.fallbackSwitchCount += 1;
        // Clear previous attempt footer metrics so stale model/tokens never leak into the replacement attempt.
        this.runFooterMetrics = null;
        if (this.nativeFooterAttemptKey) {
            this.retiredNativeFooterAttempts.add(this.nativeFooterAttemptKey);
            if (this.retiredNativeFooterAttempts.size > 64)
                this.retiredNativeFooterAttempts.delete(this.retiredNativeFooterAttempts.values().next().value);
        }
        this.nativeFooterAttemptKey = null;
        this.nativeFooterMetrics = null;
        this.beginFreshAttemptState(newRunId);
        this.pendingFallbackNoticeEpoch = this.nativeAttemptEpoch;
        this.announcedFallbackModelForEpoch = null;
    }
    canBeginReplacementRun(event) {
        const data = event?.data;
        if (this.isTerminalPhase || this.dispatchFullyComplete ||
            !this.agentRunId || !event?.runId || event.runId === this.agentRunId ||
            retiredRunIds.has(event.runId) ||
            !this.sessionAliases.has(normalizeSessionKey(event.sessionKey))) {
            return false;
        }
        const attemptFailedOrEnded = this.nativeAttemptEnded || Boolean(this.pendingNativeAttemptError);
        if (event.stream === 'metrics' && event.source === 'hook' && data?.phase === 'input') {
            if (data.agentId !== this.deps.agentId || !data.sessionId)
                return false;
            // Allow even when primary Codex failed before emitting sessionId, or when
            // fallback started before an async agent_end hook landed on the same session.
            return !this.agentSessionId || data.sessionId === this.agentSessionId;
        }
        if (event.stream === 'lifecycle' && data?.phase === 'start') {
            return attemptFailedOrEnded;
        }
        if (event.stream === 'codex_app_server.usage' && data?.phase === 'last_request') {
            if (!attemptFailedOrEnded || data.agentId !== this.deps.agentId)
                return false;
            return !this.agentSessionId || !data.sessionId || data.sessionId === this.agentSessionId;
        }
        return false;
    }
    observeNativeAttempt(event) {
        const stamped = nativeEventAttempts.get(event);
        if (stamped?.controller === this)
            return stamped.epoch === this.nativeAttemptEpoch;
        const data = event?.data ?? {};
        if (event?.runId !== this.agentRunId || !this.isNativeActivitySession(event.sessionKey) ||
            this.isTerminalPhase || this.dispatchFullyComplete)
            return false;
        if (event.stream === 'metrics' && data.phase === 'input' &&
            data.agentId === this.deps.agentId && data.sessionId &&
            (!this.agentSessionId || data.sessionId === this.agentSessionId) &&
            this.lastAttemptResetRunId !== event.runId) {
            this.beginFreshAttemptState(event.runId);
        }
        const epoch = event.stream === 'tool'
            ? this.resolveNativeToolAttempt(extractToolCallId(event)) : this.nativeAttemptEpoch;
        nativeEventAttempts.set(event, { controller: this, epoch });
        if (epoch !== this.nativeAttemptEpoch)
            return false;
        if (event.stream === 'error' || (event.stream === 'lifecycle' && data.phase === 'error')) {
            this.nativeAttemptEnded = true;
            this.pendingNativeAttemptError = sanitizeTerminalError(data.error);
            this.activeNativeTools.clear();
            this.nativeToolOrigins.clear();
        }
        else if (event.stream === 'lifecycle' && data.phase === 'end') {
            this.nativeAttemptEnded = true;
            this.activeNativeTools.clear();
            this.nativeToolOrigins.clear();
        }
        return true;
    }
    async getFooterSessionMetrics() {
        const metrics = await this.getRawFooterSessionMetrics();
        const nativeCodex = !this.runFooterMetrics && Boolean(this.nativeFooterMetrics) &&
            metrics?.model === this.nativeFooterMetrics.model;
        return (0, model_display_1.withFooterModelDisplay)(metrics, this.deps.cfg, { nativeCodex });
    }
    async getRawFooterSessionMetrics() {
        if (this.runFooterMetrics) {
            const observed = { ...this.runFooterMetrics };
            const native = this.nativeFooterMetrics;
            const sameNativeModel = native?.model && observed.model &&
                (observed.model === native.model || observed.model.endsWith(`/${native.model}`));
            const sameNativeUsage = ['inputTokens', 'outputTokens', 'cacheRead'].every((key) =>
                observed[key] === undefined || observed[key] === native?.[key]);
            if (native?.sessionId === observed.sessionId && sameNativeModel && sameNativeUsage) {
                // Native `last` is one confirmed request. Never use aggregate
                // turn usage or a configured catalog limit as current fullness.
                Object.assign(observed, native, { model: observed.model });
                return observed;
            }
            // Context ratios require a fresh store record for this exact output,
            // not merely a reused key or an earlier attempt of the same session.
            if (this.deps.resolvedFooter.context && Number.isSafeInteger(observed.inputTokens) &&
                Number.isSafeInteger(observed.outputTokens)) {
                const stored = await this.loadFooterSessionMetrics();
                const sameModel = stored?.model && observed.model &&
                    (observed.model === stored.model || observed.model.endsWith(`/${stored.model}`));
                // Pi multi-call turns accumulate input/output/cacheRead in llm_output
                // hooks, while OpenClaw's session store persists turn-summed input/output
                // alongside last-call cacheRead and fresh last-call totalTokens.
                const sameUsage =
                    (observed.inputTokens === undefined || stored?.inputTokens === observed.inputTokens) &&
                    (observed.outputTokens === undefined || stored?.outputTokens === observed.outputTokens) &&
                    (observed.cacheRead === undefined ||
                        stored?.cacheRead === observed.cacheRead ||
                        (Number.isSafeInteger(stored?.cacheRead) &&
                            stored.cacheRead >= 0 &&
                            stored.cacheRead <= observed.cacheRead));
                if (stored?.sessionId === observed.sessionId && sameModel && sameUsage &&
                    stored.totalTokensFresh === true && Number.isSafeInteger(stored.totalTokens) &&
                    stored.totalTokens >= 0 && Number.isSafeInteger(stored.contextTokens) && stored.contextTokens > 0) {
                    observed.totalTokens = stored.totalTokens;
                    observed.totalTokensFresh = true;
                    observed.contextTokens = stored.contextTokens;
                }
            }
            return observed;
        }
        if (this.nativeFooterMetrics)
            return { ...this.nativeFooterMetrics };
        const stored = await this.loadFooterSessionMetrics();
        if (stored && this.agentSessionId && stored.sessionId !== this.agentSessionId) {
            log.warn('footer metrics lookup rejected mismatched session', {runId: this.agentRunId});
            return { sessionId: this.agentSessionId };
        }
        if (stored?.sessionId) {
            this.agentSessionId = stored.sessionId;
            (0, background_task_card_1.recordSessionKeyIdentity)(this.deps.sessionKey, stored.sessionId);
        }
        return stored ?? (this.agentSessionId ? {sessionId: this.agentSessionId} : undefined);
    }
    async loadFooterSessionMetrics() {
        try {
            const runtime = lark_client_1.LarkClient.runtime;
            if (!runtime)
                return undefined;
            const cfgWithSession = this.deps.cfg;
            const sessionStorePath = cfgWithSession.sessions?.store ?? cfgWithSession.session?.store;
            const key = this.deps.sessionKey.trim().toLowerCase();
            // WORKAROUND: SDK session key round-trip bug.
            // The SDK's toAgentRequestSessionKey() strips the agent scope from keys
            // like "agent:hr:main" → "main", then toAgentStoreSessionKey() rebuilds
            // using the default agent ID → "agent:main:main".  This means metrics
            // written by the SDK always land under "agent:<defaultAgentId>:…"
            // regardless of the account-scoped agent ID the plugin routing generated.
            // Fallback: when the primary key misses, try replacing the agent-id
            // segment with the resolved default agent ID.
            // TODO: remove once the SDK preserves the original agent ID during the
            // request→store key round-trip.
            const defaultAgentId = (0, agent_runtime_1.tryResolveDefaultAgentId)(this.deps.cfg);
            const fallbackKey = defaultAgentId ? key.replace(/^(agent):[^:]+:/, `$1:${defaultAgentId}:`) : key;
            const candidateKeys = fallbackKey !== key ? [key, fallbackKey] : [key];
            // OpenClaw >=2026.11 native async SQLite/PG session store lookup (primary path)
            if (typeof agent_runtime_1.readSessionEntryAsync === 'function' && !runtime.agent?.session?.loadSessionStore) {
                const entry = await (0, agent_runtime_1.readSessionEntryAsync)({
                    cfg: this.deps.cfg,
                    agentId: this.deps.agentId,
                    sessionKey: this.deps.sessionKey,
                });
                if (entry && typeof entry === 'object') {
                    const metrics = {
                        inputTokens: typeof entry.inputTokens === 'number' ? entry.inputTokens : undefined,
                        outputTokens: typeof entry.outputTokens === 'number' ? entry.outputTokens : undefined,
                        cacheRead: typeof entry.cacheRead === 'number' ? entry.cacheRead : undefined,
                        cacheWrite: typeof entry.cacheWrite === 'number' ? entry.cacheWrite : undefined,
                        totalTokens: typeof entry.totalTokens === 'number' ? entry.totalTokens : undefined,
                        totalTokensFresh: typeof entry.totalTokensFresh === 'boolean' ? entry.totalTokensFresh : undefined,
                        contextTokens: typeof entry.contextTokens === 'number' ? entry.contextTokens : undefined,
                        model: typeof entry.model === 'string' ? entry.model : undefined,
                        sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : undefined,
                    };
                    log.debug('footer metrics lookup: session entry found', {
                        sessionKey: this.deps.sessionKey,
                        source: 'session-store-runtime.async',
                    });
                    return metrics;
                }
                log.debug('footer metrics lookup: session entry missing', {
                    sessionKey: this.deps.sessionKey,
                    candidateKeys,
                    source: 'session-store-runtime.async',
                });
                return undefined;
            }
            const sessionApi = runtime.agent?.session;
            if (sessionApi?.resolveStorePath && sessionApi?.loadSessionStore) {
                const storePath = sessionApi.resolveStorePath(sessionStorePath, { agentId: this.deps.agentId });
                const store = sessionApi.loadSessionStore(storePath);
                let entry;
                let matchedKey;
                for (const candidate of candidateKeys) {
                    const val = store[candidate];
                    if (val && typeof val === 'object') {
                        entry = val;
                        matchedKey = candidate;
                        break;
                    }
                }
                if (!entry) {
                    log.debug('footer metrics lookup: session entry missing', {
                        sessionKey: this.deps.sessionKey,
                        candidateKeys,
                        storePath,
                        source: 'runtime.agent.session',
                    });
                    return undefined;
                }
                const metrics = {
                    inputTokens: typeof entry.inputTokens === 'number' ? entry.inputTokens : undefined,
                    outputTokens: typeof entry.outputTokens === 'number' ? entry.outputTokens : undefined,
                    cacheRead: typeof entry.cacheRead === 'number' ? entry.cacheRead : undefined,
                    cacheWrite: typeof entry.cacheWrite === 'number' ? entry.cacheWrite : undefined,
                    totalTokens: typeof entry.totalTokens === 'number' ? entry.totalTokens : undefined,
                    totalTokensFresh: typeof entry.totalTokensFresh === 'boolean' ? entry.totalTokensFresh : undefined,
                    contextTokens: typeof entry.contextTokens === 'number' ? entry.contextTokens : undefined,
                    model: typeof entry.model === 'string' ? entry.model : undefined,
                    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : undefined,
                };
                log.debug('footer metrics lookup: session entry found', {
                    sessionKey: this.deps.sessionKey,
                    matchedKey,
                    storePath,
                    source: 'runtime.agent.session',
                });
                return metrics;
            }
            const channelSession = runtime.channel?.session;
            if (!channelSession?.resolveStorePath) {
                return undefined;
            }
            const storePath = channelSession.resolveStorePath(sessionStorePath, { agentId: this.deps.agentId });
            const raw = await (0, promises_1.readFile)(storePath, 'utf8');
            const parsed = JSON.parse(raw);
            const store = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? parsed
                : {};
            let entry;
            let matchedKey;
            for (const candidate of candidateKeys) {
                const val = store[candidate];
                if (val && typeof val === 'object') {
                    entry = val;
                    matchedKey = candidate;
                    break;
                }
            }
            if (!entry) {
                log.debug('footer metrics lookup: session entry missing', {
                    sessionKey: this.deps.sessionKey,
                    candidateKeys,
                    storePath,
                    source: 'channel.session.file',
                });
                return undefined;
            }
            const metrics = {
                inputTokens: typeof entry.inputTokens === 'number' ? entry.inputTokens : undefined,
                outputTokens: typeof entry.outputTokens === 'number' ? entry.outputTokens : undefined,
                cacheRead: typeof entry.cacheRead === 'number' ? entry.cacheRead : undefined,
                cacheWrite: typeof entry.cacheWrite === 'number' ? entry.cacheWrite : undefined,
                totalTokens: typeof entry.totalTokens === 'number' ? entry.totalTokens : undefined,
                totalTokensFresh: typeof entry.totalTokensFresh === 'boolean' ? entry.totalTokensFresh : undefined,
                contextTokens: typeof entry.contextTokens === 'number' ? entry.contextTokens : undefined,
                model: typeof entry.model === 'string' ? entry.model : undefined,
                sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : undefined,
            };
            log.debug('footer metrics lookup: session entry found', {
                sessionKey: this.deps.sessionKey,
                matchedKey,
                storePath,
                source: 'channel.session.file',
            });
            return metrics;
        }
        catch (err) {
            log.warn('footer metrics lookup failed', { error: String(err), sessionKey: this.deps.sessionKey });
            return undefined;
        }
    }
    constructor(deps) {
        this.deps = deps;
        this.completionGuard = (0, completion_guard_1.createCompletionGuard)({
            ...deps.completionGuard,
            agentId: deps.agentId,
            sessionKey: deps.sessionKey,
            sessionAliases: this.sessionAliases,
            question: deps.sourceText,
        });
        // Persist the turn envelope before the first visible answer chunk so
        // trusted Skill diagnostics can bind even when the card is created
        // late. This is queued off the reply call stack, and active/incomplete
        // turns are excluded from satisfaction analytics.
        this.queueFeedbackDraft();
        if (deps.toolUseDisplay.showToolUse) {
            this.toolTraceKey = (0, tool_use_trace_store_1.startToolUseTraceRun)();
        }
        this.guard = new unavailable_guard_1.UnavailableGuard({
            replyToMessageId: deps.replyToMessageId,
            getCardMessageId: () => this.cardKit.cardMessageId,
            onTerminate: () => {
                this.transition('terminated', 'UnavailableGuard', 'unavailable');
            },
        });
        this.flush = new flush_controller_1.FlushController(() => this.performFlush());
        this.imageResolver = new image_resolver_1.ImageResolver({
            cfg: deps.cfg,
            accountId: deps.accountId,
            onImageResolved: () => {
                if (!this.isTerminalPhase && this.cardKit.cardMessageId) {
                    void this.throttledCardUpdate();
                }
            },
        });
        (0, restart_card_recovery_1.clearRestartRecoveryCard)({
            sessionKey: deps.sessionKey,
            accountId: deps.accountId,
            chatId: deps.chatId,
            threadId: deps.threadId ?? (deps.replyInThread ? deps.replyToMessageId : undefined),
        });
        registerActiveController(this);
    }
    // ------------------------------------------------------------------
    // Public accessors
    // ------------------------------------------------------------------
    get cardMessageId() {
        return this.cardKit.cardMessageId;
    }
    get isTerminalPhase() {
        return reply_dispatcher_types_1.TERMINAL_PHASES.has(this.phase);
    }
    /**
     * Whether the card has been explicitly aborted (via abortCard()).
     *
     * Distinct from isTerminalPhase — creation_failed is NOT an abort;
     * it should allow fallthrough to static delivery in the factory.
     */
    get isAborted() {
        return this.phase === 'aborted';
    }
    /** Whether all later user-visible delivery was explicitly suppressed. */
    get isDeliverySuppressed() {
        return this.deliverySuppressed;
    }
    /** Whether the reply pipeline was terminated due to an unavailable message. */
    get isTerminated() {
        return this.guard.isTerminated;
    }
    /** Check if the pipeline should skip further operations for this source. */
    shouldSkipForUnavailable(source) {
        return this.guard.shouldSkip(source);
    }
    /** Attempt to terminate the pipeline due to an unavailable message error. */
    terminateIfUnavailable(source, err) {
        return this.guard.terminate(source, err);
    }
    /** Why the controller entered a terminal phase, or null if still active. */
    get terminalReason() {
        return this._terminalReason;
    }
    /** @internal — exposed for test assertions only. */
    get currentPhase() {
        return this.phase;
    }
    get shouldDisplayToolUse() {
        return this.deps.toolUseDisplay.showToolUse;
    }
    computeToolUseDisplay() {
        if (!this.shouldDisplayToolUse)
            return null;
        const traceSteps = (0, tool_use_trace_store_1.getToolUseTraceSteps)(this.toolTraceKey);
        return (0, tool_use_display_1.normalizeToolUseDisplay)({
            traceSteps,
            showFullPaths: this.deps.toolUseDisplay.showFullPaths,
            showResultDetails: this.deps.nativeProgress !== true && this.deps.toolUseDisplay.showToolResultDetails,
        });
    }
    get visibleToolUseElapsedMs() {
        // Run waiting time is shown by the heartbeat; it is not tool execution time.
        if (this.deps.nativeProgress === true)
            return undefined;
        if (!this.shouldDisplayToolUse || !this.toolUse.startedAt) {
            return undefined;
        }
        return this.toolUse.elapsedMs || Date.now() - this.toolUse.startedAt;
    }
    computeToolUseTitleSuffix(display) {
        if (!this.shouldDisplayToolUse)
            return undefined;
        const stepCount = display?.stepCount ?? 0;
        return stepCount > 0
            ? (0, tool_use_display_1.buildToolUseTitleSuffix)({
                stepCount,
                displayedStepCount: display?.displayedStepCount ?? stepCount,
                omittedStepCount: display?.omittedStepCount ?? 0,
            })
            : undefined;
    }
    buildFeedbackDraftRecord() {
        const feedback = this.deps.feedback;
        if (!feedback)
            return null;
        return {
            cfg: this.deps.cfg,
            feedbackConfig: feedback.config,
            runtime: lark_client_1.LarkClient.runtime,
            turnId: feedback.turnId,
            channel: 'feishu',
            accountId: feedback.accountId,
            agentId: feedback.agentId,
            sessionKey: feedback.sessionKey,
            sessionId: this.agentSessionId ?? undefined,
            runId: this.agentRunId ?? undefined,
            chatId: feedback.chatId,
            threadId: feedback.threadId,
            promptMessageId: feedback.sourceMessageId,
            requesterOpenId: feedback.requesterId,
            chatType: feedback.chatType,
            promptText: feedback.sourceText,
            eligibleSkills: feedback.eligibleSkills,
            status: 'active',
            startedAtMs: feedback.startedAt,
        };
    }
    buildFeedbackFinalRecord(answerText, cardSequence, status = 'completed') {
        const feedback = this.deps.feedback;
        if (!feedback || !this.cardKit.cardMessageId)
            return null;
        return {
            cfg: this.deps.cfg,
            feedbackConfig: feedback.config,
            runtime: lark_client_1.LarkClient.runtime,
            turnId: feedback.turnId,
            accountId: feedback.accountId,
            agentId: feedback.agentId,
            sessionKey: feedback.sessionKey,
            sessionId: this.agentSessionId ?? undefined,
            runId: this.agentRunId ?? undefined,
            chatId: feedback.chatId,
            answerMessageId: this.cardKit.cardMessageId,
            answerText,
            status,
            completedAtMs: Date.now(),
            cardSequence,
        };
    }
    queueFeedbackDraft() {
        if (this.feedbackDraftQueued)
            return;
        const record = this.buildFeedbackDraftRecord();
        if (!record)
            return;
        this.feedbackDraftQueued = true;
        setImmediate(() => {
            if (this.feedbackDraftPersisted)
                return;
            try {
                (0, feedback_store_1.registerFeedbackTurn)(record);
                this.feedbackDraftPersisted = true;
            }
            catch (err) {
                log.warn('feedback turn draft persistence failed', {
                    turnId: record.turnId,
                    error: String(err),
                });
            }
        });
    }
    persistFeedbackFinal(answerText, cardSequence, status = 'completed') {
        if (this.feedbackFinalQueued)
            return true;
        const record = this.buildFeedbackFinalRecord(answerText, cardSequence, status);
        if (!record)
            return false;
        try {
            // The draft was originally queued away from the reply call stack.
            // Upsert it synchronously here as well so a very fast completion
            // cannot expose clickable controls before the turn exists.
            const draft = this.buildFeedbackDraftRecord();
            if (draft && !this.feedbackDraftPersisted) {
                (0, feedback_store_1.registerFeedbackTurn)(draft);
                this.feedbackDraftPersisted = true;
            }
            (0, feedback_store_1.finalizeFeedbackTurn)(record);
            this.feedbackFinalQueued = true;
            return true;
        }
        catch (err) {
            log.warn('feedback turn final persistence failed', {
                turnId: record.turnId,
                error: String(err),
            });
            return false;
        }
    }
    // ------------------------------------------------------------------
    // Unified callback guard
    // ------------------------------------------------------------------
    /**
     * Unified callback guard — returns true if the pipeline is active
     * and the callback should proceed.
     *
     * Combines three checks:
     * 1. guard.isTerminated — message recalled/deleted
     * 2. guard.shouldSkip(source) — eagerly detect unavailable messages
     * 3. isTerminalPhase — completed/aborted/terminated/creation_failed
     */
    shouldProceed(source) {
        if (this.deliverySuppressed || this.guard.isTerminated || this.guard.shouldSkip(source))
            return false;
        return !this.isTerminalPhase;
    }
    // ------------------------------------------------------------------
    // State machine
    // ------------------------------------------------------------------
    isStaleCreate(epoch) {
        return epoch !== this.createEpoch;
    }
    transition(to, source, reason) {
        const from = this.phase;
        if (from === to)
            return false;
        if (!reply_dispatcher_types_1.PHASE_TRANSITIONS[from].has(to)) {
            log.warn('phase transition rejected', { from, to, source });
            return false;
        }
        this.phase = to;
        log.info('phase transition', { from, to, source, reason });
        if (reply_dispatcher_types_1.TERMINAL_PHASES.has(to)) {
            this._terminalReason = reason ?? null;
            this.onEnterTerminalPhase();
        }
        return true;
    }
    onEnterTerminalPhase() {
        this.stopNativeHeartbeat();
        unregisterActiveController(this);
        if (this.phase !== 'creation_failed')
            this.completionGuard.close();
        this.createEpoch += 1;
        this.cancelPendingToolUseStatusUpdate();
        this.flush.cancelPendingFlush();
        this.flush.complete();
        this.disposeShutdownHook?.();
        this.disposeShutdownHook = null;
        if (this.phase === 'terminated' || this.phase === 'creation_failed') {
            (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
        }
    }
    bindCorrelation(runId, toolCallId, observedSessionKey) {
        if (!bindControllerRun(this, runId, observedSessionKey))
            return false;
        registerControllerToolCall(this, toolCallId);
        return true;
    }
    enqueueAgentEvent(event) {
        const currentAttempt = this.observeNativeAttempt(event);
        // Observe arrival before card IO can stall the event queue. Replayed
        // events retain their original local timestamp instead of becoming new activity.
        const receivedAt = captureNativeEventArrival(event);
        if (currentAttempt && this.isNativeActivityEvent(event))
            this.noteNativeActivity(receivedAt);
        // Observe synchronously: Stop/output hooks may race asynchronous card flushes.
        if (currentAttempt) {
            this.completionGuard.observeEvent(event);
            this.observeFooterMetrics(event);
        }
        this.agentEventChain = this.agentEventChain
            .then(() => this.onAgentEvent(event))
            .catch((err) => {
            log.warn('agent event routing failed', {
                runId: event?.runId,
                sessionKey: event?.sessionKey,
                stream: event?.stream,
                error: String(err),
            });
        });
        return this.agentEventChain;
    }
    markToolUseActivity() {
        if (!this.toolUse.startedAt) {
            this.toolUse.startedAt = Date.now();
        }
        this.toolUse.elapsedMs = Date.now() - this.toolUse.startedAt;
        this.toolUse.isActive = true;
    }
    captureToolUseElapsed() {
        if (!this.toolUse.startedAt)
            return;
        this.toolUse.elapsedMs = Date.now() - this.toolUse.startedAt;
        this.toolUse.isActive = false;
    }
    rebuildProgressText() {
        while (this.progress.itemOrder.length > MAX_PROGRESS_ITEMS) {
            const removed = this.progress.itemOrder.shift();
            if (removed)
                this.progress.itemsById.delete(removed);
        }
        let entries = this.progress.itemOrder
            .map((itemId) => this.progress.itemsById.get(itemId))
            .filter((entry) => Boolean(entry));
        while (entries.length > 1 && entries.join(PROGRESS_SEPARATOR).length > MAX_PROGRESS_TOTAL_CHARS) {
            const removed = this.progress.itemOrder.shift();
            if (removed)
                this.progress.itemsById.delete(removed);
            entries = this.progress.itemOrder
                .map((itemId) => this.progress.itemsById.get(itemId))
                .filter((entry) => Boolean(entry));
        }
        this.progress.completedText = entries.join(PROGRESS_SEPARATOR).slice(0, MAX_PROGRESS_TOTAL_CHARS);
    }
    captureProgressText(value, itemId) {
        const rawText = value?.trim();
        if (!rawText || this.deps.progressDisplay === 'off')
            return false;
        const text = rawText.length > MAX_PROGRESS_ITEM_CHARS
            ? `${rawText.slice(0, MAX_PROGRESS_ITEM_CHARS - 1)}…`
            : rawText;
        let key = itemId?.trim();
        if (!key) {
            for (const existing of this.progress.itemsById.values()) {
                if (existing === text)
                    return false;
            }
            key = `legacy:${this.progress.nextLegacyId}`;
            this.progress.nextLegacyId += 1;
        }
        if (this.progress.itemsById.get(key) === text)
            return false;
        if (!this.progress.itemsById.has(key)) {
            this.progress.itemOrder.push(key);
        }
        this.progress.itemsById.set(key, text);
        this.rebuildProgressText();
        return true;
    }
    noteBufferedBlockText(rawText) {
        if (this.deps.bufferFinalUntilComplete !== true || this.deps.progressDisplay === 'off' || this.sawNativePreambleInAttempt)
            return;
        if (!this.shouldProceed('noteBufferedBlockText'))
            return;
        const raw = typeof rawText === 'string' ? rawText : '';
        const split = (0, builder_1.splitReasoningText)(raw);
        const candidate = (split.answerText ?? (0, builder_1.stripReasoningTags)(raw)).trim();
        if (!candidate || candidate === reply_runtime_1.SILENT_REPLY_TOKEN)
            return;
        this.pendingPreToolProgressText = candidate;
    }
    promotePendingPreToolProgress() {
        if (this.deps.bufferFinalUntilComplete !== true || this.deps.progressDisplay === 'off')
            return false;
        if (this.sawNativePreambleInAttempt) {
            this.pendingPreToolProgressText = '';
            return false;
        }
        const candidate = this.pendingPreToolProgressText.trim();
        this.pendingPreToolProgressText = '';
        if (!candidate || candidate === reply_runtime_1.SILENT_REPLY_TOKEN)
            return false;
        return this.captureProgressText(candidate);
    }
    enqueuePreToolAssistantProgress(rawText) {
        if (this.deps.bufferFinalUntilComplete !== true || this.deps.progressDisplay === 'off')
            return;
        if (this.sawNativePreambleInAttempt || !this.shouldProceed('enqueuePreToolAssistantProgress'))
            return;
        const candidate = typeof rawText === 'string' ? rawText.trim() : '';
        if (!candidate || candidate === reply_runtime_1.SILENT_REPLY_TOKEN)
            return;
        this.pendingPreToolProgressText = '';
        this.noteNativeActivity();
        if (!this.captureProgressText(candidate))
            return;
        this.agentEventChain = this.agentEventChain
            .then(async () => {
            if (!this.shouldProceed('onPreToolAssistantProgress'))
                return;
            await this.ensureCardCreated();
            if (!this.shouldProceed('onPreToolAssistantProgress.postCreate'))
                return;
            if (!this.cardKit.cardMessageId)
                return;
            await this.throttledCardUpdate();
        })
            .catch((err) => {
            log.warn('onPreToolAssistantProgress failed', { err: String(err) });
        });
    }
    get terminalProgressText() {
        return this.deps.progressDisplay === 'live-and-collapsed'
            ? this.progress.completedText || undefined
            : undefined;
    }
    finalizePendingToolUse(source) {
        try {
            const finalized = (0, tool_use_trace_store_1.finalizeToolUseTraceRun)(this.toolTraceKey, {
                markYieldAsSuccess: source === 'onIdle',
            });
            if (finalized > 0) {
                log.warn('finalized tool calls without a correlated terminal event', {
                    sessionKey: this.deps.sessionKey,
                    source,
                    count: finalized,
                });
            }
        }
        catch (err) {
            log.warn('finalizePendingToolUse failed', {
                sessionKey: this.deps.sessionKey,
                source,
                error: String(err),
            });
        }
    }
    // ------------------------------------------------------------------
    // SDK callback bindings
    // ------------------------------------------------------------------
    /**
     * Handle a deliver() call in streaming card mode.
     *
     * Accumulates text from the SDK's deliver callbacks to build the
     * authoritative "completedText" for the final card.
     */
    async onReplyStart() {
        if (this.deps.nativeProgress !== true || this.deps.progressDisplay === 'off')
            return;
        if (this.queuedFollowupWaiting && !this.queuedFollowupActivated)
            return;
        if (this.nativeRunStartedAt === null) {
            this.nativeRunStartedAt = Date.now();
            this.nativeLastActivityAt = this.nativeRunStartedAt;
        }
        await this.updateNativeStatus('正在处理请求…', true);
        this.scheduleNativeHeartbeat();
    }
    bindExplicitRunId(runId, observedSessionKey) {
        if (this.deliverySuppressed || this.isTerminalPhase)
            return false;
        const normalized = normalizeCorrelationId(runId);
        if (!normalized)
            return false;
        return bindControllerRun(this, normalized, observedSessionKey ?? this.deps.sessionKey);
    }
    async enterQueuedFollowup(opts = {}) {
        if (this.deliverySuppressed || this.isTerminalPhase || this.queuedFollowupActivated)
            return;
        this.queuedFollowupWaiting = true;
        this.stopNativeHeartbeat();
        // Detach from session-alias routing while waiting in the followup queue so
        // the currently running previous turn (e.g. a background continuation or
        // another user's turn) can never hijack or bind to this queued card.
        detachControllerAliases(this);
        const statusText = (typeof opts?.statusText === 'string' && opts.statusText.trim())
            ? opts.statusText.trim()
            : reply_dispatcher_types_1.QUEUED_FOLLOWUP_STATUS_TEXT;
        if (this.deps.nativeProgress === true && this.deps.progressDisplay !== 'off') {
            this.nativeStatus = statusText;
            await this.ensureCardCreated();
            if (!this.shouldProceed('queuedFollowup.postCreate') || this.queuedFollowupActivated)
                return;
            if (this.lastFlushedNativeStatus !== this.buildNativeProgressText()) {
                await this.flush.flush();
            }
            return;
        }
        await this.ensureCardCreated();
    }
    async activateQueuedFollowupRun(runId, observedSessionKey) {
        if (this.deliverySuppressed || this.isTerminalPhase)
            return;
        const normalizedRunId = normalizeCorrelationId(runId);
        if (this.queuedFollowupActivated && (!normalizedRunId || this.agentRunId === normalizedRunId))
            return;
        this.queuedFollowupWaiting = false;
        this.queuedFollowupActivated = true;
        const now = Date.now();
        this.dispatchStartTime = now;
        this.nativeRunStartedAt = now;
        this.nativeLastActivityAt = now;
        if (this.deps.feedback) {
            this.deps.feedback.startedAt = now;
        }
        if (normalizedRunId) {
            bindControllerRun(this, normalizedRunId, observedSessionKey ?? this.deps.sessionKey);
        }
        else {
            registerActiveController(this);
        }
        if (this.deps.nativeProgress === true && this.deps.progressDisplay !== 'off') {
            await this.updateNativeStatus('正在处理请求…', true);
            this.scheduleNativeHeartbeat();
            return;
        }
        await this.ensureCardCreated();
    }
    async finalizeQueuedFollowupNotice(noticeText) {
        if (this.deliverySuppressed || this.isTerminalPhase)
            return;
        if (this.cardCreationPromise) {
            await this.cardCreationPromise;
        }
        if (this.deliverySuppressed || this.isTerminalPhase)
            return;
        if (!this.cardKit.cardMessageId) {
            this.suppressDelivery('queued_followup_dropped_without_card');
            return;
        }
        const cleaned = (typeof noticeText === 'string' && noticeText.trim())
            ? noticeText.trim()
            : '当前请求未执行，请稍后重试。';
        this.queuedFollowupWaiting = false;
        this.queuedFollowupNoticeOnly = true;
        this.text.completedText = cleaned;
        this.text.accumulatedText = cleaned;
        this.completionGuardStatus = 'accepted';
        this.deliberateSilentReply = false;
        this.markFullyComplete();
        await this.onIdle();
    }
    isNativeHeartbeatRunning() {
        return this.deps.nativeProgress === true && this.deps.progressDisplay !== 'off' &&
            this.nativeRunStartedAt !== null && !this.nativeRunEnded && !this.dispatchFullyComplete &&
            this.phase === 'streaming' && Boolean(this.cardKit.cardMessageId) &&
            !(this.cardKit.originalCardKitCardId && !this.cardKit.cardKitCardId) &&
            this.shouldProceed('nativeHeartbeat');
    }
    stopNativeHeartbeat() {
        if (this.nativeHeartbeatTimer !== null) {
            clearTimeout(this.nativeHeartbeatTimer);
            this.nativeHeartbeatTimer = null;
        }
    }
    scheduleNativeHeartbeat() {
        if (this.nativeHeartbeatTimer !== null || this.nativeHeartbeatInFlight || !this.isNativeHeartbeatRunning())
            return;
        this.nativeHeartbeatTimer = setTimeout(async () => {
            this.nativeHeartbeatTimer = null;
            if (!this.isNativeHeartbeatRunning())
                return;
            this.nativeHeartbeatInFlight = true;
            try {
                // Shared flush mutex and terminal guards own all card writes.
                // Timed text is independent of nativeStatus deduplication.
                await this.flush.throttledUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.PATCH_MS);
            }
            catch {
                log.warn('native progress heartbeat update failed');
            }
            finally {
                this.nativeHeartbeatInFlight = false;
                this.scheduleNativeHeartbeat();
            }
        }, NATIVE_HEARTBEAT_MS);
        this.nativeHeartbeatTimer.unref?.();
    }
    isNativeActivitySession(sessionKey) {
        const alias = normalizeSessionKey(sessionKey);
        return !alias || this.sessionAliases.has(alias);
    }
    isNativeActivityEvent(event) {
        return normalizeCorrelationId(event?.runId) === this.agentRunId &&
            Boolean(this.agentRunId) && this.isNativeActivitySession(event?.sessionKey) &&
            ['item', 'plan', 'tool', 'assistant', 'reasoning', 'lifecycle'].includes(event?.stream);
    }
    noteNativeActivity(receivedAt = Date.now()) {
        if (this.deps.nativeProgress !== true || this.nativeRunEnded || this.dispatchFullyComplete || this.isTerminalPhase)
            return;
        if (!Number.isFinite(receivedAt) || receivedAt < 0 || receivedAt > Date.now())
            return;
        if (this.nativeRunStartedAt === null)
            this.nativeRunStartedAt = receivedAt;
        // Delayed events neither move the clock backwards nor make an old
        // event appear newly received when the card queue resumes.
        if (receivedAt < this.nativeRunStartedAt)
            return;
        this.nativeLastActivityAt = Math.max(this.nativeLastActivityAt ?? receivedAt, receivedAt);
    }
    async noteNativeTool(toolCallId, terminal, source = 'direct', toolName = 'tool', receivedAt = Date.now()) {
        if (this.deps.nativeProgress !== true || this.nativeRunEnded || this.dispatchFullyComplete || this.isTerminalPhase)
            return;
        // Public events replace only shadows in the same tool family. Some
        // native operations have hooks but no public projection at all.
        const family = (0, tool_use_trace_store_1.normalizeToolLifecycleFamily)(toolName);
        if (source === 'public' && !this.nativePublicToolFamilies.has(family)) {
            this.nativePublicToolFamilies.add(family);
            for (const [id, origin] of this.nativeToolOrigins) {
                if (origin.family === family && origin.source !== 'public') {
                    this.activeNativeTools.delete(id);
                    this.nativeToolOrigins.delete(id);
                }
            }
        }
        else if (source !== 'public' && this.nativePublicToolFamilies.has(family)) {
            return;
        }
        this.noteNativeActivity(receivedAt);
        const key = normalizeCorrelationId(toolCallId);
        if (key) {
            if (terminal) {
                this.activeNativeTools.delete(key);
                this.nativeToolOrigins.delete(key);
                this.terminalNativeTools.add(key);
                if (this.terminalNativeTools.size > 256)
                    this.terminalNativeTools.delete(this.terminalNativeTools.values().next().value);
            }
            else if (!this.terminalNativeTools.has(key) && this.activeNativeTools.size < 256) {
                this.activeNativeTools.add(key);
                this.nativeToolOrigins.set(key, {source, family});
            }
        }
        await this.updateNativeStatus(this.activeNativeTools.size ? '正在等待工具结果…' : '等待后续输出…');
        this.scheduleNativeHeartbeat();
    }
    buildNativeProgressText() {
        if (this.deps.nativeProgress !== true || this.deps.progressDisplay === 'off')
            return '';
        if (this.nativeRunStartedAt === null)
            return this.nativeStatus;
        const now = Date.now();
        const state = this.nativeRunEnded ? '正在交付答复' : this.nativeAttemptEnded ? '等待运行结果处理' : this.activeNativeTools.size ? '工具处理中' : '等待后续输出';
        const elapsed = formatProgressDuration(now - this.nativeRunStartedAt);
        const idle = formatProgressDuration(now - (this.nativeLastActivityAt ?? this.nativeRunStartedAt));
        return `${this.nativeStatus}\n\n${state} · 本轮累计耗时 ${elapsed} · 距最近运行事件 ${idle}`;
    }
    async updateNativeStatus(text, immediate = false) {
        if (this.deps.nativeProgress !== true || this.deps.progressDisplay === 'off' || !this.shouldProceed('nativeProgress'))
            return;
        if (this.nativeStatus === text)
            return;
        this.nativeStatus = text;
        await this.ensureCardCreated();
        if (!this.shouldProceed('nativeProgress.postCreate'))
            return;
        this.scheduleNativeHeartbeat();
        if (immediate)
            await this.flush.flush();
        else
            await this.flush.throttledUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.PATCH_MS);
    }
    setCompletionGuardState(result) {
        if ((this.isTerminalPhase && this.phase !== 'creation_failed') || !result || result.status === 'ignored')
            return;
        this.completionGuardStatus = result.status;
        if (result.status === 'revising' || result.status === 'incomplete') {
            // Never retain a rejected candidate in answer text or progress history.
            this.deliberateSilentReply = false;
            this.text.accumulatedText = '';
            this.text.completedText = '';
            this.text.streamingPrefix = '';
            this.text.lastPartialText = '';
            this.pendingFinalChunks = [];
            this.pendingBlockMediaChunks = [];
            this.pendingBufferedMediaUrls = [];
            this.pendingPreToolProgressText = '';
            void this.updateNativeStatus(result.status === 'revising'
                ? '正在继续核查…' : '正在结束本轮处理…').catch(() => {
                log.warn('native completion status update failed');
            });
        }
    }
    logCompletionDecision(stage, result) {
        const state = this.completionGuard.snapshot();
        log.info('completion guard decision', {
            stage, runId: this.agentRunId, sessionId: this.agentSessionId,
            attempt: this.nativeAttemptEpoch, status: result?.status,
            reason: result?.reason, completionEvidence: state.completionEvidence,
            revisions: state.revisions, startedTools: state.startedTools,
            completedTools: state.completedTools, failedTools: state.failedTools,
        });
    }
    getBackgroundContinuationInfo(sessionKeyOverride, runIdOverride) {
        const candidateKeys = [];
        const addKey = (raw) => {
            if (typeof raw !== 'string')
                return;
            const trimmed = raw.trim();
            if (trimmed && !candidateKeys.includes(trimmed))
                candidateKeys.push(trimmed);
        };
        addKey(sessionKeyOverride);
        addKey(this.deps.sessionKey);
        for (const alias of this.sessionAliases) {
            addKey(alias);
        }
        const effectiveRunId = normalizeCorrelationId(runIdOverride) || this.agentRunId || undefined;
        for (const key of candidateKeys) {
            const info = (0, background_task_card_1.getRunBackgroundContinuationInfo)({
                sessionKey: key,
                runId: effectiveRunId,
            });
            if (info.active)
                return info;
        }
        return this.backgroundPendingInfo?.active ? this.backgroundPendingInfo : undefined;
    }
    shouldTreatAsBackgroundHandoff(candidateText, bgInfo) {
        if (!bgInfo?.active)
            return false;
        if (bgInfo.yielded)
            return true;
        const trimmed = typeof candidateText === 'string' ? candidateText.trim() : '';
        if (!trimmed || trimmed === reply_runtime_1.SILENT_REPLY_TOKEN)
            return true;
        if ((0, background_task_card_1.hasBackgroundPendingNotice)(trimmed))
            return true;
        const assessment = (0, completion_content_1.isIncompleteCompletion)(trimmed, { stage: 'delivery', toolObserved: true });
        return assessment.incomplete;
    }
    formatBackgroundContinuationReply(candidateText, bgInfo) {
        const trimmedCandidate = typeof candidateText === 'string' ? candidateText.trim() : '';
        const cleanedCandidate = trimmedCandidate === reply_runtime_1.SILENT_REPLY_TOKEN ? '' : trimmedCandidate;
        const ack = typeof bgInfo?.yieldAcknowledgment === 'string' ? bgInfo.yieldAcknowledgment.trim() : '';
        const base = cleanedCandidate || ack;
        const notice = (0, background_task_card_1.formatBackgroundPendingNotice)(bgInfo);
        if (!base)
            return notice;
        if ((0, background_task_card_1.hasBackgroundPendingNotice)(base)) {
            const tasks = Array.isArray(bgInfo?.tasks) ? bgInfo.tasks : [];
            const missingTasks = tasks.filter((task) => task && !base.includes(task));
            if (missingTasks.length > 0 && tasks.length > 0 && !base.includes('当前后台任务')) {
                const taskSummary = (0, background_task_card_1.formatBackgroundTasksSummary)(tasks);
                if (taskSummary)
                    return `${base}\n\n⏳ **当前后台任务**：${taskSummary}`;
            }
            return base;
        }
        return `${base}\n\n${notice}`;
    }
    async beforeFinalize(event, ctx) {
        try {
            const invitation = auth_delivery.authorizationReply(this.authorizationChallenges);
            if (!invitation) {
                const bgInfo = this.getBackgroundContinuationInfo(ctx?.sessionKey ?? event?.sessionKey, event?.runId ?? ctx?.runId);
                if (bgInfo && this.shouldTreatAsBackgroundHandoff(event?.lastAssistantMessage ?? '', bgInfo)) {
                    this.backgroundPendingInfo = bgInfo;
                    const result = { status: 'accepted', reason: 'background-continuation', hookResult: { action: 'continue' } };
                    this.logCompletionDecision('stop', result);
                    this.setCompletionGuardState(result);
                    return result.hookResult;
                }
            }
            const result = this.completionGuard.evaluate(invitation ? { ...event, lastAssistantMessage: invitation } : event, ctx);
            this.logCompletionDecision('stop', result);
            this.setCompletionGuardState(result);
            if (!invitation && result.status !== 'revising' && result.status !== 'incomplete' && isExactSilentReplyToken(event?.lastAssistantMessage)) {
                this.noteDeliberateSilentReply('before_finalize');
            }
            return result.hookResult;
        }
        catch {
            this.setCompletionGuardState({ status: 'incomplete', reason: 'guard-error' });
            return { action: 'continue' };
        }
    }
    validateFinalDelivery(text, options = {}) {
        const allowBackgroundHandoff = options?.allowBackgroundHandoff !== false;
        // A generated authorization invitation is the actionable result of this
        // turn. Do not depend on the model copying the URL, or expose all tools.
        const invitation = auth_delivery.authorizationReply(this.authorizationChallenges);
        if (invitation) {
            text = invitation;
        }
        const trimmed = typeof text === 'string' ? text.trim() : '';
        const bgInfo = !invitation && allowBackgroundHandoff ? this.getBackgroundContinuationInfo() : undefined;
        if (bgInfo && this.shouldTreatAsBackgroundHandoff(text, bgInfo)) {
            this.backgroundPendingInfo = bgInfo;
            this.completionGuardStatus = 'accepted';
            this.logCompletionDecision('delivery', { status: 'accepted', reason: 'background-continuation' });
            return this.formatBackgroundContinuationReply(text, bgInfo);
        }
        if (isExactSilentReplyToken(trimmed)) {
            if (this.completionGuardStatus === 'revising') {
                this.completionGuardStatus = 'incomplete';
                this.deliberateSilentReply = false;
            }
            else {
                this.noteDeliberateSilentReply('validate_final_delivery');
            }
            return '';
        }
        try {
            const result = this.completionGuard.validateDelivery(text);
            this.logCompletionDecision('delivery', result);
            this.setCompletionGuardState(result);
        }
        catch {
            this.setCompletionGuardState({ status: 'incomplete', reason: 'guard-error' });
        }
        if (this.completionGuardStatus === 'incomplete' && this.mediaDeliverySummary) {
            this.completionGuardStatus = 'accepted';
            return this.mediaDeliverySummary;
        }
        return this.completionGuardStatus === 'incomplete' ? INCOMPLETE_REPLY_TEXT : text;
    }
    async noteBufferedBlockMediaCandidate(rawText, mediaUrls = []) {
        if (this.deps.bufferFinalUntilComplete !== true)
            return;
        if (!this.shouldProceed('noteBufferedBlockMediaCandidate'))
            return;
        this.pendingPreToolProgressText = '';
        const raw = typeof rawText === 'string' ? rawText : '';
        const split = (0, builder_1.splitReasoningText)(raw);
        const candidate = (split.answerText ?? (0, builder_1.stripReasoningTags)(raw)).trim();
        if (candidate && candidate !== reply_runtime_1.SILENT_REPLY_TOKEN) {
            if (this.pendingBlockMediaChunks[this.pendingBlockMediaChunks.length - 1] !== candidate) {
                this.pendingBlockMediaChunks.push(candidate);
            }
        }
        for (const rawUrl of mediaUrls) {
            const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
            if (url && !this.pendingBufferedMediaUrls.includes(url)) {
                this.pendingBufferedMediaUrls.push(url);
            }
        }
        if (candidate || this.pendingBufferedMediaUrls.length > 0) {
            await this.ensureCardCreated();
        }
    }
    hasPendingFinalText() {
        return Boolean(
            this.pendingFinalChunks.length > 0
            || this.pendingBlockMediaChunks.length > 0
            || this.text.completedText.trim()
            || this.authorizationChallenges.size > 0
        );
    }
    appendMediaFailureNote(failureCount) {
        const note = failureCount > 1 ? `\n\n⚠️ 有 ${failureCount} 个附件上传或发送失败。` : '\n\n⚠️ 附件上传或发送失败。';
        if (this.pendingFinalChunks.length > 0) {
            this.pendingFinalChunks[this.pendingFinalChunks.length - 1] += note;
        }
        else if (this.pendingBlockMediaChunks.length > 0) {
            this.pendingBlockMediaChunks[this.pendingBlockMediaChunks.length - 1] += note;
        }
        else if (this.text.completedText.trim()) {
            this.text.completedText += note;
        }
    }
    consumePendingBufferedMediaUrls() {
        if (this.completionGuardStatus === 'revising' || this.completionGuardStatus === 'incomplete' || this.isTerminated) {
            this.pendingBufferedMediaUrls = [];
            return [];
        }
        const urls = this.pendingBufferedMediaUrls.slice();
        this.pendingBufferedMediaUrls = [];
        return urls;
    }
    consumePendingBlockMediaText() {
        const text = this.pendingBlockMediaChunks.join('\n\n').trim();
        this.pendingBlockMediaChunks = [];
        return text;
    }
    prepareFinalReply(options = {}) {
        if (this.queuedFollowupNoticeOnly)
            return;
        if (this.deps.bufferFinalUntilComplete !== true)
            return;
        const allowBackgroundHandoff = options?.allowBackgroundHandoff !== false;
        const finalCandidate = this.pendingFinalChunks.join('\n\n').trim();
        const blockMediaCandidate = this.pendingBlockMediaChunks.join('\n\n').trim();
        const candidate = finalCandidate || blockMediaCandidate;
        this.pendingFinalChunks = [];
        this.pendingBlockMediaChunks = [];
        this.pendingPreToolProgressText = '';
        const bgInfo = allowBackgroundHandoff ? this.getBackgroundContinuationInfo() : undefined;
        const text = candidate || this.authorizationChallenges.size || bgInfo?.active
            ? this.validateFinalDelivery(candidate, { allowBackgroundHandoff })
            : this.mediaDeliverySummary;
        this.text.completedText = text;
        this.text.accumulatedText = text;
    }
    async onDeliver(payload, kind) {
        if (kind !== 'final' && kind !== 'block')
            return;
        if (!this.shouldProceed('onDeliver'))
            return;
        if (kind === 'final' && this.deps.bufferFinalUntilComplete === true) {
            this.pendingPreToolProgressText = '';
            const raw = payload.text ?? '';
            const split = (0, builder_1.splitReasoningText)(raw);
            const candidate = split.answerText ?? (0, builder_1.stripReasoningTags)(raw);
            const trimmedCandidate = candidate.trim();
            if (trimmedCandidate && isExactSilentReplyToken(trimmedCandidate)) {
                this.noteDeliberateSilentReply('deliver_final');
            }
            else if (trimmedCandidate) {
                this.deliberateSilentReply = false;
                this.pendingFinalChunks.push(candidate);
                await this.ensureCardCreated();
            }
            return;
        }
        const text = kind === 'final'
            ? this.validateFinalDelivery(payload.text ?? '')
            : payload.text ?? '';
        if (!text.trim())
            return;
        await this.ensureCardCreated();
        if (!this.shouldProceed('onDeliver.postCreate'))
            return;
        if (!this.cardKit.cardMessageId)
            return;
        this.captureToolUseElapsed();
        const split = (0, builder_1.splitReasoningText)(text);
        if (split.reasoningText && !split.answerText)
            return;
        this.reasoning.isReasoningPhase = false;
        const answerText = split.answerText ?? text;
        if (kind === 'block') {
            // Runtime commentary is the only authoritative progress channel in buffered mode.
            if (this.deps.bufferFinalUntilComplete === true)
                return;
            this.captureProgressText(answerText);
            if (this.deps.progressDisplay === 'off')
                return;
            // Partial streaming normally already owns the live text. For a
            // non-streamed block, append it once so progress remains visible.
            if (!this.text.lastPartialText && !this.text.accumulatedText.includes(answerText)) {
                this.text.accumulatedText += (this.text.accumulatedText ? '\n\n' : '') + answerText;
                this.text.streamingPrefix = this.text.accumulatedText;
                await this.throttledCardUpdate();
            }
            return;
        }
        // Only final delivery is authoritative after the native Stop gate.
        if (kind === 'final' && this.deps.bufferFinalUntilComplete === true) {
            this.text.lastPartialText = '';
            this.text.accumulatedText = '';
            this.text.streamingPrefix = '';
        }
        // 累积 deliver 文本用于最终卡片
        this.text.completedText += (this.text.completedText ? '\n\n' : '') + answerText;
        // 没有流式数据时，用 deliver 文本显示在卡片上
        if (!this.text.lastPartialText && !this.text.streamingPrefix) {
            this.text.accumulatedText += (this.text.accumulatedText ? '\n\n' : '') + answerText;
            this.text.streamingPrefix = this.text.accumulatedText;
            await this.throttledCardUpdate();
        }
    }
    async onReasoningStream(payload) {
        if (ignoreSilentRun(payload))
            return;
        // This callback is already scoped to the controller. If correlation
        // metadata is supplied, reject a different run/session before observing activity.
        if (payload?.runId && payload.runId !== this.agentRunId)
            return;
        // Observe transport activity only; never retain or publish reasoning text.
        this.noteNativeActivity();
    }
    async onProgressItem(payload, receivedAt = Date.now()) {
        if (ignoreSilentRun(payload))
            return;
        if (!this.shouldProceed('onProgressItem'))
            return;
        if (!this.bindCorrelation(payload.runId, undefined, payload.sessionKey))
            return;
        if (payload.kind && payload.kind !== 'preamble')
            return;
        this.noteNativeActivity(receivedAt);
        this.sawNativePreambleInAttempt = true;
        this.pendingPreToolProgressText = '';
        if (!this.captureProgressText(payload.progressText, payload.itemId))
            return;
        await this.ensureCardCreated();
        if (!this.shouldProceed('onProgressItem.postCreate'))
            return;
        if (!this.cardKit.cardMessageId)
            return;
        await this.throttledCardUpdate();
    }
    async onAgentEvent(event) {
        if (!this.shouldProceed('onAgentEvent'))
            return;
        const receivedAt = captureNativeEventArrival(event);
        const knownSession = this.isNativeActivitySession(event?.sessionKey);
        const data = event?.data && typeof event.data === 'object' ? event.data : {};
        const eventToolCallId = extractToolCallId(event);
        if (!this.bindCorrelation(event?.runId, eventToolCallId, event?.sessionKey))
            return;
        const currentAttempt = this.observeNativeAttempt(event);
        // Old attempt tool rows remain useful history. Its text/end/error can
        // never end or overwrite the replacement attempt after queued card IO.
        if (!currentAttempt && event?.stream !== 'tool')
            return;
        if (currentAttempt)
            this.completionGuard.observeEvent(event);
        // This hook is emitted only by the trusted operator tool execution.
        // Existing session/run correlation prevents delivery to another chat.
        if (currentAttempt && event.source === 'hook' && event.stream === 'tool' && data.phase === 'result'
            && /^auth_operator_(?:lark|bytedcli|bytecloud)_login$/.test(data.name || '')) {
            this.authorizationChallenges.delete(data.name);
            const challenge = auth_delivery.extractAuthorizationChallenge(data.name, data.authorizationChallenge);
            if (challenge) this.authorizationChallenges.set(data.name, challenge);
        }
        const emitFallbackSwitchUpdate = async () => {
            if (this.pendingFallbackNoticeEpoch !== this.nativeAttemptEpoch)
                return false;
            const currentModelDisplay = this.currentObservedModelDisplay();
            const announceKey = currentModelDisplay ?? '__pending__';
            if (this.announcedFallbackModelForEpoch === announceKey)
                return false;
            this.announcedFallbackModelForEpoch = announceKey;
            let statusText;
            if (currentModelDisplay) {
                statusText = this.previousAttemptModelDisplay && currentModelDisplay !== this.previousAttemptModelDisplay
                    ? `已自动切换至备用模型 ${currentModelDisplay}，继续执行排查…`
                    : `正在使用 ${currentModelDisplay} 继续执行排查…`;
            }
            else {
                statusText = '已切换至备用执行通道，继续排查中…';
            }
            const updatedProgress = this.captureProgressText(`🔄 ${statusText}`, `fallback:switch:${this.nativeAttemptEpoch}`);
            await this.updateNativeStatus(statusText, true);
            if (updatedProgress) {
                await this.ensureCardCreated();
                if (this.shouldProceed('onAgentEvent.fallbackSwitch') && this.cardKit.cardMessageId) {
                    await this.throttledCardUpdate();
                }
            }
            this.scheduleNativeHeartbeat();
            return true;
        };
        if (['metrics', 'codex_app_server.usage'].includes(event?.stream)) {
            const announced = await emitFallbackSwitchUpdate();
            if (!announced && event.stream === 'metrics' && data.phase === 'input') {
                await this.updateNativeStatus(this.nativeAttemptEpoch > 1 ? '正在恢复执行…' : '正在处理请求…');
                this.scheduleNativeHeartbeat();
            }
            return; // Scalar metrics were captured before the asynchronous queue.
        }
        const activityAt = currentAttempt && knownSession && this.isNativeActivityEvent(event) ? receivedAt : null;
        if (activityAt !== null)
            this.noteNativeActivity(activityAt);
        if (event?.stream === 'error' || (event?.stream === 'lifecycle' && data.phase === 'error')) {
            const reason = summarizeTransientAttemptError(this.pendingNativeAttemptError ?? data.error);
            const prevModel = this.currentObservedModelDisplay();
            const statusText = prevModel
                ? `模型 ${prevModel} 遇到${reason}，正在重试或切换备用模型…`
                : `本次模型请求遇到${reason}，正在重试或切换备用模型…`;
            const progressLine = `⚠️ ${statusText}`;
            const updatedProgress = this.captureProgressText(progressLine, `fallback:error:${this.nativeAttemptEpoch}`);
            await this.updateNativeStatus(statusText, true);
            if (updatedProgress && this.cardKit.cardMessageId) {
                await this.throttledCardUpdate();
            }
            this.scheduleNativeHeartbeat();
            return;
        }
        if (event?.stream === 'lifecycle' && data.phase === 'start') {
            await emitFallbackSwitchUpdate();
        }
        if (event?.stream === 'item') {
            if (data.kind === 'preamble' && typeof data.progressText === 'string') {
                await this.onProgressItem({
                    itemId: typeof data.itemId === 'string' ? data.itemId : undefined,
                    kind: data.kind,
                    phase: typeof data.phase === 'string' ? data.phase : undefined,
                    progressText: data.progressText,
                    runId: event.runId,
                    sessionKey: event.sessionKey,
                }, activityAt);
            }
            return;
        }
        if (this.deps.nativeProgress === true) {
            if (event?.stream === 'plan') {
                const total = data.planTotal;
                const completed = data.planCompleted;
                if (Number.isInteger(total) && total > 0 && Number.isInteger(completed))
                    await this.updateNativeStatus(`正在执行计划（已完成 ${Math.min(completed, total)}/${total} 项）…`);
                return;
            }
            if (event?.stream === 'lifecycle') {
                if (data.phase === 'start')
                    await this.onReplyStart();
                else if (data.phase === 'end') {
                    await this.updateNativeStatus(this.pendingNativeAttemptError
                        ? '本次模型请求未完成，正在处理后续执行…' : '本次执行已结束，等待处理结果…');
                    this.scheduleNativeHeartbeat();
                }
                return;
            }
            if (currentAttempt && event?.stream === 'tool') {
                if (data.phase === 'start' || data.phase === 'result')
                    await this.noteNativeTool(eventToolCallId, data.phase === 'result', event?.source === 'hook' ? 'hook' : 'public', data.name, activityAt);
                // Preserve a bounded, collapsed tool timeline below the status.
            }
        }
        if (event?.stream !== 'tool')
            return;
        const phase = typeof data.phase === 'string' ? data.phase : '';
        const promotedPreToolProgress = currentAttempt && phase === 'start'
            ? this.promotePendingPreToolProgress()
            : false;
        if (!this.shouldDisplayToolUse) {
            if (promotedPreToolProgress) {
                await this.ensureCardCreated();
                if (this.shouldProceed('onAgentEvent.preToolProgress.postCreate') && this.cardKit.cardMessageId) {
                    await this.throttledCardUpdate();
                }
            }
            return;
        }
        const toolName = typeof data.name === 'string' ? data.name : 'tool';
        const toolCallId = eventToolCallId || undefined;
        const source = event?.source === 'hook' ? 'hook' : 'public';
        const attemptEpoch = nativeEventAttempts.get(event)?.epoch ?? this.resolveNativeToolAttempt(toolCallId);
        if (phase === 'start') {
            (0, tool_use_trace_store_1.recordToolUseStart)({
                traceKey: this.toolTraceKey,
                toolName,
                toolParams: data.args,
                toolCallId,
                runId: event.runId,
                attemptEpoch,
                source,
            });
        }
        else if (phase === 'result') {
            const status = typeof data.status === 'string' ? data.status.toLowerCase() : undefined;
            const failed = data.isError === true || (status != null && !['success', 'succeeded', 'completed', 'done'].includes(status));
            (0, tool_use_trace_store_1.recordToolUseEnd)({
                traceKey: this.toolTraceKey,
                toolName,
                toolCallId,
                runId: event.runId,
                attemptEpoch,
                result: this.deps.nativeProgress === true ? { status } : data.result ?? {
                    status,
                    meta: data.meta,
                },
                error: failed
                    ? this.deps.nativeProgress !== true && typeof data.error === 'string'
                        ? data.error
                        : this.deps.nativeProgress === true
                            ? (0, tool_use_display_1.summarizeNativeToolError)(data) : `tool ${status ?? 'failed'}`
                    : undefined,
                durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
                source,
            });
        }
        else {
            return;
        }
        this.markToolUseActivity();
        await this.ensureCardCreated();
        if (!this.shouldProceed('onAgentEvent.tool.postCreate'))
            return;
        if (!this.cardKit.cardMessageId)
            return;
        if (promotedPreToolProgress) {
            if (this.cardKit.cardKitCardId) {
                this.toolUsePanelRevision += 1;
            }
            await this.throttledCardUpdate();
            return;
        }
        if (this.cardKit.cardKitCardId) {
            await this.throttledToolUseStatusUpdate();
            return;
        }
        await this.throttledCardUpdate();
    }
    async onToolStart(payload) {
        if (ignoreSilentRun(payload))
            return;
        if (!this.shouldProceed('onToolStart'))
            return;
        if (payload.phase && payload.phase !== 'start')
            return;
        const toolCallId = payload.toolCallId ?? payload.itemId;
        const attemptEpoch = this.resolveNativeToolAttempt(toolCallId);
        if (!this.bindCorrelation(payload.runId, toolCallId, payload.sessionKey))
            return;
        const promotedPreToolProgress = attemptEpoch === this.nativeAttemptEpoch
            ? this.promotePendingPreToolProgress()
            : false;
        if (attemptEpoch === this.nativeAttemptEpoch)
            await this.noteNativeTool(toolCallId, false, 'direct', payload.name ?? 'tool');
        if (!this.shouldDisplayToolUse) {
            if (promotedPreToolProgress) {
                await this.ensureCardCreated();
                if (this.shouldProceed('onToolStart.preToolProgress.postCreate') && this.cardKit.cardMessageId) {
                    await this.throttledCardUpdate();
                }
            }
            return;
        }
        (0, tool_use_trace_store_1.recordToolUseStart)({
            traceKey: this.toolTraceKey,
            toolName: payload.name ?? 'tool',
            toolParams: payload.args,
            toolCallId,
            runId: payload.runId,
            attemptEpoch,
            source: 'direct',
        });
        this.markToolUseActivity();
        await this.ensureCardCreated();
        if (!this.shouldProceed('onToolStart.postCreate'))
            return;
        if (!this.cardKit.cardMessageId)
            return;
        if (promotedPreToolProgress) {
            if (this.cardKit.cardKitCardId) {
                this.toolUsePanelRevision += 1;
            }
            await this.throttledCardUpdate();
            return;
        }
        if (this.cardKit.cardKitCardId) {
            await this.throttledToolUseStatusUpdate();
            return;
        }
        await this.throttledCardUpdate();
    }
    async onCommandOutput(payload) {
        if (ignoreSilentRun(payload))
            return;
        if (!this.shouldProceed('onCommandOutput'))
            return;
        const toolCallId = payload.toolCallId ?? payload.itemId;
        const attemptEpoch = this.resolveNativeToolAttempt(toolCallId);
        if (!this.bindCorrelation(payload.runId, toolCallId, payload.sessionKey))
            return;
        const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : undefined;
        const terminalStatuses = new Set([
            'completed', 'succeeded', 'success', 'done',
            'failed', 'error', 'declined', 'cancelled', 'canceled',
            'timed_out', 'timeout', 'blocked', 'aborted', 'unknown',
        ]);
        const terminal = ['end', 'result', 'completed'].includes(payload.phase) ||
            (status != null && terminalStatuses.has(status)) ||
            typeof payload.exitCode === 'number';
        if (attemptEpoch === this.nativeAttemptEpoch)
            await this.noteNativeTool(toolCallId, terminal, 'direct', payload.name ?? 'bash');
        if (!this.shouldDisplayToolUse)
            return;
        if (terminal) {
            const failedStatuses = new Set([
                'failed', 'error', 'declined', 'cancelled', 'canceled',
                'timed_out', 'timeout', 'blocked', 'aborted', 'unknown',
            ]);
            const failedByStatus = status != null && failedStatuses.has(status);
            const failedByExit = typeof payload.exitCode === 'number' && payload.exitCode !== 0;
            const failureLabel = failedByStatus ? status : failedByExit ? `exit ${payload.exitCode}` : undefined;
            (0, tool_use_trace_store_1.recordToolUseEnd)({
                traceKey: this.toolTraceKey,
                toolName: payload.name ?? 'bash',
                toolCallId,
                runId: payload.runId,
            attemptEpoch,
                result: {
                    status,
                    exitCode: payload.exitCode,
                    durationMs: payload.durationMs,
                    cwd: this.deps.nativeProgress === true ? undefined : payload.cwd,
                },
                error: failureLabel ? (this.deps.nativeProgress === true
                    ? (0, tool_use_display_1.summarizeNativeToolError)(payload) : `command ${failureLabel}`) : undefined,
                durationMs: payload.durationMs,
                source: 'direct',
            });
        }
        // Raw command output is intentionally not copied into the card trace.
        await this.onToolPayload({});
    }
    async onPatchSummary(payload) {
        if (ignoreSilentRun(payload))
            return;
        if (!this.shouldProceed('onPatchSummary'))
            return;
        const toolCallId = payload.toolCallId ?? payload.itemId;
        const attemptEpoch = this.resolveNativeToolAttempt(toolCallId);
        if (!this.bindCorrelation(payload.runId, toolCallId, payload.sessionKey))
            return;
        const terminal = payload.phase == null ||
            ['end', 'result', 'completed'].includes(payload.phase);
        if (attemptEpoch === this.nativeAttemptEpoch)
            await this.noteNativeTool(toolCallId, terminal, 'direct', payload.name ?? 'apply_patch');
        if (!this.shouldDisplayToolUse)
            return;
        if (terminal) {
            (0, tool_use_trace_store_1.recordToolUseEnd)({
                traceKey: this.toolTraceKey,
                toolName: payload.name ?? 'apply_patch',
                toolCallId,
                runId: payload.runId,
            attemptEpoch,
                result: {
                    phase: payload.phase,
                    added: payload.added,
                    modified: payload.modified,
                    deleted: payload.deleted,
                },
                source: 'direct',
            });
        }
        await this.onToolPayload({});
    }
    async onToolPayload(_payload) {
        if (!this.shouldProceed('onToolPayload'))
            return;
        if (!this.shouldDisplayToolUse)
            return;
        this.markToolUseActivity();
        await this.ensureCardCreated();
        if (!this.shouldProceed('onToolPayload.postCreate'))
            return;
        if (!this.cardKit.cardMessageId)
            return;
        if (this.cardKit.cardKitCardId) {
            await this.throttledToolUseStatusUpdate();
            return;
        }
        await this.throttledCardUpdate();
    }
    async onPartialReply(payload) {
        if (ignoreSilentRun(payload))
            return;
        if (!this.shouldProceed('onPartialReply'))
            return;
        if (payload?.runId && !this.bindCorrelation(payload.runId, undefined, payload?.sessionKey))
            return;
        this.noteNativeActivity();
        // Use splitReasoningText (consistent with onDeliver/onReasoningStream)
        // to extract <think> tag content before stripping it from the answer.
        // Reasoning bodies are deliberately discarded because upstream does
        // not classify them as publishable summaries versus raw reasoning.
        const rawText = payload.text ?? '';
        const split = (0, builder_1.splitReasoningText)(rawText);
        const text = split.answerText ?? (0, builder_1.stripReasoningTags)(rawText);
        log.debug('onPartialReply', { len: text.length });
        if (this.deps.bufferFinalUntilComplete === true) {
            const trimmed = text.trim();
            if (trimmed) {
                if (isExactSilentReplyToken(trimmed)) {
                    this.noteDeliberateSilentReply('partial_reply');
                    return;
                }
                if (isSilentReplyPrefix(trimmed)) {
                    log.debug('onPartialReply: buffering NO_REPLY prefix');
                    return;
                }
                this.deliberateSilentReply = false;
                if (!this.sawNativePreambleInAttempt) {
                    this.pendingPreToolProgressText = trimmed;
                }
                await this.updateNativeStatus('正在整理答复…');
            }
            return;
        }
        if (!text)
            return;
        this.captureToolUseElapsed();
        if (!this.reasoning.reasoningStartTime) {
            this.reasoning.reasoningStartTime = Date.now();
        }
        if (this.reasoning.isReasoningPhase) {
            this.reasoning.isReasoningPhase = false;
            this.reasoning.reasoningElapsedMs = this.reasoning.reasoningStartTime
                ? Date.now() - this.reasoning.reasoningStartTime
                : 0;
        }
        // Each partial is the current snapshot. A shorter candidate is not
        // evidence of commentary and must never be copied into progress.
        if (payload.replace === true)
            this.text.streamingPrefix = '';
        this.text.lastPartialText = text;
        this.text.accumulatedText = this.text.streamingPrefix ? this.text.streamingPrefix + '\n\n' + text : text;
        // NO_REPLY 缓冲
        if (!this.text.streamingPrefix && isSilentReplyPrefix(this.text.accumulatedText)) {
            if (isExactSilentReplyToken(this.text.accumulatedText)) {
                this.noteDeliberateSilentReply('partial_reply_unbuffered');
            }
            log.debug('onPartialReply: buffering NO_REPLY prefix');
            return;
        }
        this.deliberateSilentReply = false;
        await this.ensureCardCreated();
        if (!this.shouldProceed('onPartialReply.postCreate'))
            return;
        if (!this.cardKit.cardMessageId)
            return;
        if (this.deps.progressDisplay === 'off')
            return;
        await this.throttledCardUpdate();
    }
    async onError(err, info) {
        if (this.isTerminalPhase && this.phase !== 'creation_failed')
            return;
        this.prepareFinalReply({ allowBackgroundHandoff: false });
        if (this.guard.terminate('onError', err))
            return;
        log.error(`${info.kind} reply failed`, { error: String(err) });
        this.captureToolUseElapsed();
        this.finalizePendingToolUse('onError');
        this.finalizeCard('onError', 'error');
        await this.flush.waitForFlush();
        if (this.cardCreationPromise)
            await this.cardCreationPromise;
        const errorEffectiveCardId = this.cardKit.cardKitCardId ?? this.cardKit.originalCardKitCardId;
        const footerMetrics = this.needsFooterMetrics() ? await this.getFooterSessionMetrics() : undefined;
        const toolUseDisplay = this.computeToolUseDisplay();
        const errorDetail = sanitizeTerminalError(err);
        try {
            if (this.cardKit.cardMessageId) {
                const rawErrorText = this.text.accumulatedText
                    ? `${this.text.accumulatedText}\n\n---\n**Error**: ${errorDetail}`
                    : `**Error**: ${errorDetail}`;
                this.persistFeedbackFinal(
                    rawErrorText,
                    errorEffectiveCardId ? this.cardKit.cardKitSequence + 1 : 0,
                    'failed',
                );
                const terminalContent = prepareTerminalCardContent({
                    text: rawErrorText,
                    reasoningText: this.reasoning.accumulatedReasoningText || undefined,
                }, this.imageResolver);
                const errorCard = (0, builder_1.buildCardContent)('complete', {
                    text: terminalContent.text,
                    progressText: this.terminalProgressText,
                    reasoningText: terminalContent.reasoningText,
                    reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
                    toolUseSteps: toolUseDisplay?.steps,
                    toolUseTitleSuffix: this.computeToolUseTitleSuffix(toolUseDisplay),
                    toolUseElapsedMs: this.visibleToolUseElapsedMs,
                    showToolUse: this.shouldDisplayToolUse,
                    elapsedMs: this.elapsed(),
                    isError: true,
                    footer: this.deps.resolvedFooter,
                    footerMetrics,
                });
                if (errorEffectiveCardId) {
                    await this.closeStreamingAndUpdate(errorEffectiveCardId, errorCard, 'onError');
                }
                else {
                    await (0, send_1.updateCardFeishu)({
                        cfg: this.deps.cfg,
                        messageId: this.cardKit.cardMessageId,
                        card: errorCard,
                        accountId: this.deps.accountId,
                    });
                }
            }
        }
        catch {
            // Ignore update failures during error handling
        }
        finally {
            (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
        }
    }
    async onIdle() {
        if (this.guard.isTerminated || this.guard.shouldSkip('onIdle'))
            return;
        if (!this.dispatchFullyComplete)
            return;
        if (this.isTerminalPhase)
            return;
        if (this.pendingNativeAttemptError) {
            await this.onError(new Error(this.pendingNativeAttemptError), { kind: 'final' });
            return;
        }
        this.captureToolUseElapsed();
        this.finalizePendingToolUse('onIdle');
        this.prepareFinalReply();
        if (!this.text.completedText.trim() && this.deps.bufferFinalUntilComplete !== true) {
            const bgInfo = this.getBackgroundContinuationInfo();
            if (bgInfo && this.shouldTreatAsBackgroundHandoff(this.text.accumulatedText, bgInfo)) {
                this.backgroundPendingInfo = bgInfo;
                this.completionGuardStatus = 'accepted';
                this.text.completedText = this.formatBackgroundContinuationReply(this.text.accumulatedText, bgInfo);
            }
        }
        if (this.completionGuardStatus === 'revising')
            this.completionGuardStatus = 'incomplete';
        this.finalizeCard('onIdle', 'normal');
        await this.flush.waitForFlush();
        if (this.cardCreationPromise) {
            await this.cardCreationPromise;
            await new Promise((resolve) => setTimeout(resolve, 0));
            await this.flush.waitForFlush();
        }
        const idleEffectiveCardId = this.cardKit.cardKitCardId ?? this.cardKit.originalCardKitCardId;
        let terminalFallbackCardData = null;
        try {
            if (this.cardKit.cardMessageId) {
                if (idleEffectiveCardId) {
                    try {
                        await this.closeStreamingMode(idleEffectiveCardId, 'onIdle');
                    }
                    catch (closeErr) {
                        if (this.guard.terminate('onIdle.closeStreamingMode', closeErr)) {
                            return;
                        }
                        log.warn('onIdle: closeStreamingMode failed, continuing to final card update', {
                            cardId: idleEffectiveCardId,
                            error: extractApiDetail(closeErr),
                        });
                    }
                }
                const trimmedAccumulated = this.text.accumulatedText.trim();
                const isNoReplyLeak = !this.text.completedText && isSilentReplyPrefix(trimmedAccumulated);
                const incomplete = this.completionGuardStatus === 'incomplete';
                const isBackgroundPending = Boolean(this.backgroundPendingInfo) && !incomplete;
                const visibleReplyText = incomplete ? INCOMPLETE_REPLY_TEXT
                    : this.text.completedText || (this.deps.bufferFinalUntilComplete === true || isNoReplyLeak ? '' : this.text.accumulatedText);
                const hasVisibleReply = Boolean(visibleReplyText.trim());
                const isDeliberateSilent = !hasVisibleReply
                    && !incomplete
                    && !isBackgroundPending
                    && (this.deliberateSilentReply || isExactSilentReplyToken(trimmedAccumulated));
                const displayText = hasVisibleReply
                    ? visibleReplyText
                    : isDeliberateSilent
                        ? reply_dispatcher_types_1.SILENT_REPLY_ACK_TEXT
                        : reply_dispatcher_types_1.EMPTY_REPLY_FALLBACK_TEXT;
                if (!hasVisibleReply) {
                    if (isDeliberateSilent) {
                        log.info('reply ended with deliberate NO_REPLY, finalizing card with gentle acknowledgment');
                    }
                    else if (!this.text.completedText && !this.text.accumulatedText) {
                        log.warn('reply completed without visible text, using empty-reply fallback');
                    }
                    else {
                        log.warn('reply completed without visible text after suppression, using empty-reply fallback');
                    }
                }
                // 等待图片异步解析（最多 15s），避免终态卡片留占位符
                const resolvedDisplayText = await this.imageResolver.resolveImagesAwait(displayText, 15_000);
                const idleToolUseDisplay = this.computeToolUseDisplay();
                const terminalContent = prepareTerminalCardContent({
                    text: resolvedDisplayText,
                    reasoningText: this.reasoning.accumulatedReasoningText || undefined,
                }, this.imageResolver);
                const footerMetrics = this.needsFooterMetrics() ? await this.getFooterSessionMetrics() : undefined;
                const feedbackPersisted = !this.deps.feedback || this.persistFeedbackFinal(
                    resolvedDisplayText,
                    idleEffectiveCardId ? this.cardKit.cardKitSequence + 1 : 0,
                    incomplete ? 'failed' : hasVisibleReply ? 'completed' : 'no_reply',
                );
                const feedbackReady = hasVisibleReply && !incomplete && !isBackgroundPending && !this.queuedFollowupNoticeOnly && feedbackPersisted;
                const showToolUseInCompleteCard = (isDeliberateSilent || this.queuedFollowupNoticeOnly) && !(idleToolUseDisplay?.steps?.length)
                    ? false
                    : this.shouldDisplayToolUse;
                const completeCardData = {
                    text: terminalContent.text,
                    progressText: this.terminalProgressText,
                    reasoningText: terminalContent.reasoningText,
                    reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
                    toolUseSteps: idleToolUseDisplay?.steps,
                    toolUseTitleSuffix: this.computeToolUseTitleSuffix(idleToolUseDisplay),
                    toolUseElapsedMs: this.visibleToolUseElapsedMs,
                    showToolUse: showToolUseInCompleteCard,
                    elapsedMs: this.elapsed(),
                    isError: !hasVisibleReply && !isDeliberateSilent,
                    isIncomplete: incomplete,
                    isBackgroundPending,
                    footer: this.deps.resolvedFooter,
                    footerMetrics,
                    feedback: this.deps.feedback && feedbackReady
                        ? { turnId: this.deps.feedback.turnId, portal: this.deps.feedback.config.portal }
                        : undefined,
                    disableCharts: !idleEffectiveCardId,
                };
                terminalFallbackCardData = {
                    ...completeCardData,
                    feedback: undefined,
                    disableCharts: true,
                };
                const updateFinalCard = async (card, source) => {
                    await this.runWithTransientTransportRetry(`onIdle.updateFinalCard.${source}`, async (attempt) => {
                        if (idleEffectiveCardId) {
                            const seqBeforeUpdate = this.cardKit.cardKitSequence;
                            this.cardKit.cardKitSequence += 1;
                            log.info('onIdle: updating final card', {
                                source,
                                seqBefore: seqBeforeUpdate,
                                seqAfter: this.cardKit.cardKitSequence,
                                ...(attempt > 0 ? { retryAttempt: attempt } : {}),
                            });
                            await (0, cardkit_1.updateCardKitCard)({
                                cfg: this.deps.cfg,
                                cardId: idleEffectiveCardId,
                                card: (0, builder_1.toCardKit2)(card),
                                sequence: this.cardKit.cardKitSequence,
                                accountId: this.deps.accountId,
                            });
                            return;
                        }
                        await (0, send_1.updateCardFeishu)({
                            cfg: this.deps.cfg,
                            messageId: this.cardKit.cardMessageId,
                            card,
                            accountId: this.deps.accountId,
                        });
                    });
                };
                let completeCard = (0, builder_1.buildCardContent)('complete', completeCardData);
                try {
                    await updateFinalCard(completeCard, 'complete');
                }
                catch (initialError) {
                    if (this.guard.terminate('onIdle.updateFinalCard', initialError)) {
                        return;
                    }
                    const hadCharts = (0, chart_elements_1.cardHasChartElements)(completeCard);
                    if (hadCharts) {
                        log.warn('final card update with chart elements failed; retrying without charts', {
                            error: String(initialError),
                        });
                        const noChartData = { ...completeCardData, disableCharts: true };
                        const noChartCard = (0, builder_1.buildCardContent)('complete', noChartData);
                        try {
                            await updateFinalCard(noChartCard, 'chart_fallback');
                        }
                        catch (noChartError) {
                            if (this.guard.terminate('onIdle.chartFallback', noChartError)) {
                                return;
                            }
                            if (!noChartData.feedback)
                                throw noChartError;
                            log.warn('final card update with feedback failed after chart fallback; retrying without feedback', {
                                error: String(noChartError),
                            });
                            const plainCard = (0, builder_1.buildCardContent)('complete', {
                                ...noChartData,
                                feedback: undefined,
                            });
                            await updateFinalCard(plainCard, 'feedback_fallback');
                        }
                    }
                    else {
                        if (!completeCardData.feedback)
                            throw initialError;
                        // Feedback is an enhancement, never a completion dependency.
                        // If building feedback elements or Feishu rejecting a feedback
                        // element fails, retry the exact final answer without the
                        // feedback section so progress still collapses and the runtime
                        // footer becomes visible.
                        log.warn('final card update with feedback failed; retrying without feedback', {
                            error: String(initialError),
                        });
                        const fallbackCard = (0, builder_1.buildCardContent)('complete', {
                            ...completeCardData,
                            feedback: undefined,
                        });
                        await updateFinalCard(fallbackCard, 'feedback_fallback');
                    }
                }
                log.info('reply completed, card finalized', {
                    elapsedMs: this.elapsed(),
                    isCardKit: !!idleEffectiveCardId,
                });
            }
        }
        catch (err) {
            if (this.guard.terminate('onIdle', err) || this.deliverySuppressed) {
                log.warn('final card update stopped due to unavailable message or suppressed delivery', {
                    error: String(err),
                });
            }
            else if (terminalFallbackCardData) {
                log.warn('final card update failed; attempting new reply card fallback', {
                    error: extractApiDetail(err),
                });
                try {
                    const fallbackCard = (0, builder_1.toCardKit2)((0, builder_1.buildCardContent)('complete', terminalFallbackCardData));
                    const sent = await this.runWithTransientTransportRetry('onIdle.sendFallbackCard', () => (0, send_1.sendCardFeishu)({
                        cfg: this.deps.cfg,
                        to: this.deps.chatId,
                        card: fallbackCard,
                        replyToMessageId: this.deps.replyToMessageId,
                        replyInThread: this.deps.replyInThread,
                        accountId: this.deps.accountId,
                    }));
                    log.info('reply completed via new reply card fallback', {
                        elapsedMs: this.elapsed(),
                        fallbackMessageId: sent?.messageId,
                    });
                }
                catch (fallbackErr) {
                    log.error('final card update and fallback reply card both failed', {
                        error: extractApiDetail(fallbackErr),
                        originalError: extractApiDetail(err),
                    });
                }
            }
            else {
                log.warn('final card update failed', { error: String(err) });
            }
        }
        finally {
            (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
        }
    }
    // ------------------------------------------------------------------
    // External control
    // ------------------------------------------------------------------
    noteDeliberateSilentReply(source = 'unknown') {
        if (this.isTerminalPhase && this.phase !== 'creation_failed')
            return;
        if (!this.deliberateSilentReply) {
            log.debug('deliberate silent reply observed', {
                source,
                sessionKey: this.deps.sessionKey,
                runId: this.agentRunId,
            });
        }
        this.deliberateSilentReply = true;
    }
    clearDeliberateSilentReply() {
        this.deliberateSilentReply = false;
    }
    markMediaDelivered(linkFallback = false) {
        if (this.isTerminalPhase && this.phase !== 'creation_failed')
            return;
        this.deliberateSilentReply = false;
        this.mediaDeliverySummary = linkFallback
            ? '附件上传未成功，已发送可打开的链接。'
            : this.mediaDeliverySummary || '已发送附件。';
        this.completionGuardStatus = 'accepted';
    }
    markFullyComplete(opts?: { deliberateSilent?: boolean }) {
        this.nativeRunEnded = true;
        this.stopNativeHeartbeat();
        if (opts?.deliberateSilent === true) {
            this.noteDeliberateSilentReply('dispatch_result');
        }
        log.debug('markFullyComplete', {
            completedTextLen: this.text.completedText.length,
            accumulatedTextLen: this.text.accumulatedText.length,
            deliberateSilentReply: this.deliberateSilentReply,
        });
        this.dispatchFullyComplete = true;
    }
    suppressDelivery(reason = 'source_message_recalled') {
        if (this.deliverySuppressed)
            return;
        // This is intentionally local-only. In particular it must not call
        // abortCard(), patch an existing card, or create a new IM fallback.
        this.deliverySuppressed = true;
        this.captureToolUseElapsed();
        this.finalizePendingToolUse('suppressDelivery');
        this.transition('aborted', 'suppressDelivery', 'unavailable');
        (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
        log.info('reply delivery suppressed', {
            reason,
            sessionKey: this.deps.sessionKey,
        });
    }
    async abortCard(opts?: { isRestartShutdown?: boolean }) {
        if (this.deliverySuppressed)
            return;
        try {
            const isRestartShutdown = Boolean(opts?.isRestartShutdown || (0, restart_card_recovery_1.isGatewayRestartStopping)());
            this.captureToolUseElapsed();
            this.finalizePendingToolUse('abortCard');
            if (!this.transition('aborted', 'abortCard', 'abort'))
                return;
            // transition() already executed onEnterTerminalPhase (cancel + complete + dispose hook)
            // Only need to wait for any in-flight flush to finish
            await this.flush.waitForFlush();
            if (this.cardCreationPromise)
                await this.cardCreationPromise;
            const effectiveCardId = this.cardKit.cardKitCardId ?? this.cardKit.originalCardKitCardId;
            const elapsedMs = Date.now() - this.dispatchStartTime;
            const abortToolUseDisplay = this.computeToolUseDisplay();
            const restartNotice = restart_card_recovery_1.RESTART_INTERRUPTED_NOTICE;
            const trimmedAccumulated = this.text.accumulatedText.trim();
            const abortBodyText = isRestartShutdown
                ? (trimmedAccumulated ? `${trimmedAccumulated}\n\n---\n${restartNotice}` : restartNotice)
                : (this.text.accumulatedText || 'Aborted.');
            const terminalContent = prepareTerminalCardContent({
                text: abortBodyText,
                reasoningText: this.reasoning.accumulatedReasoningText || undefined,
            }, this.imageResolver);
            const footerMetrics = this.needsFooterMetrics() ? await this.getFooterSessionMetrics() : undefined;
            if (effectiveCardId) {
                const abortCardContent = (0, builder_1.buildCardContent)('complete', {
                    text: terminalContent.text,
                    progressText: this.terminalProgressText,
                    reasoningText: terminalContent.reasoningText,
                    reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
                    toolUseSteps: abortToolUseDisplay?.steps,
                    toolUseTitleSuffix: this.computeToolUseTitleSuffix(abortToolUseDisplay),
                    toolUseElapsedMs: this.visibleToolUseElapsedMs,
                    showToolUse: this.shouldDisplayToolUse,
                    elapsedMs,
                    isRestartInterrupted: isRestartShutdown,
                    isAborted: true,
                    footer: this.deps.resolvedFooter,
                    footerMetrics,
                });
                await this.closeStreamingAndUpdate(effectiveCardId, abortCardContent, 'abortCard');
                log.info('abortCard completed', { effectiveCardId, isRestartShutdown });
            }
            else if (this.cardKit.cardMessageId) {
                // IM fallback: 卡片不是通过 CardKit 发的，用 im.message.patch 更新
                const abortCard = (0, builder_1.buildCardContent)('complete', {
                    text: terminalContent.text,
                    progressText: this.terminalProgressText,
                    reasoningText: terminalContent.reasoningText,
                    reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
                    toolUseSteps: abortToolUseDisplay?.steps,
                    toolUseTitleSuffix: this.computeToolUseTitleSuffix(abortToolUseDisplay),
                    toolUseElapsedMs: this.visibleToolUseElapsedMs,
                    showToolUse: this.shouldDisplayToolUse,
                    elapsedMs,
                    isRestartInterrupted: isRestartShutdown,
                    isAborted: true,
                    footer: this.deps.resolvedFooter,
                    footerMetrics,
                });
                await (0, send_1.updateCardFeishu)({
                    cfg: this.deps.cfg,
                    messageId: this.cardKit.cardMessageId,
                    card: abortCard,
                    accountId: this.deps.accountId,
                });
                log.info('abortCard completed (IM fallback)', {
                    messageId: this.cardKit.cardMessageId,
                    isRestartShutdown,
                });
            }
            if (isRestartShutdown && (effectiveCardId || this.cardKit.cardMessageId)) {
                const fb = this.deps.feedback;
                (0, restart_card_recovery_1.saveRestartRecoveryCard)({
                    sessionKey: this.deps.sessionKey,
                    accountId: this.deps.accountId,
                    chatId: this.deps.chatId,
                    threadId: this.deps.threadId ?? (this.deps.replyInThread ? this.deps.replyToMessageId : undefined),
                    replyToMessageId: this.deps.replyToMessageId,
                    replyInThread: Boolean(this.deps.replyInThread || this.deps.threadId),
                    cardId: effectiveCardId ?? undefined,
                    cardMessageId: this.cardKit.cardMessageId ?? undefined,
                    sequence: this.cardKit.cardKitSequence,
                    resolvedFooter: this.deps.resolvedFooter,
                    sessionId: this.agentSessionId ?? undefined,
                    createdAt: this.dispatchStartTime,
                    abortedAt: Date.now(),
                    preAbortText: trimmedAccumulated ? trimmedAccumulated.slice(0, 2000) : undefined,
                    preAbortProgressText: this.terminalProgressText?.trim() ? this.terminalProgressText.trim().slice(0, 2000) : undefined,
                    feedback: fb ? {
                        turnId: fb.turnId,
                        accountId: fb.accountId,
                        agentId: fb.agentId,
                        sessionKey: fb.sessionKey,
                        chatId: fb.chatId,
                        threadId: fb.threadId,
                        sourceMessageId: fb.sourceMessageId,
                        requesterId: fb.requesterId,
                        chatType: fb.chatType,
                        sourceText: fb.sourceText,
                        eligibleSkills: fb.eligibleSkills,
                        startedAt: fb.startedAt,
                    } : undefined,
                });
            }
        }
        catch (err) {
            log.warn('abortCard failed', { error: String(err) });
        }
        finally {
            (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
        }
    }
    // ------------------------------------------------------------------
    // Internal: card creation
    // ------------------------------------------------------------------
    async ensureCardCreated() {
        if (this.guard.shouldSkip('ensureCardCreated.precheck'))
            return;
        if (this.cardKit.cardMessageId || this.phase === 'creation_failed' || this.isTerminalPhase) {
            return;
        }
        if (this.cardCreationPromise) {
            await this.cardCreationPromise;
            return;
        }
        if (!this.transition('creating', 'ensureCardCreated'))
            return;
        this.createEpoch += 1;
        const epoch = this.createEpoch;
        this.cardCreationPromise = (async () => {
            try {
                try {
                    // Step 1: Create card entity
                    const initialNativeStatusText = this.deps.nativeProgress === true ? this.buildNativeProgressText() : undefined;
                    const cId = await (0, cardkit_1.createCardEntity)({
                        cfg: this.deps.cfg,
                        card: (0, builder_1.buildStreamingPreAnswerCard)({ forwardFeedback: Boolean(this.deps.feedback?.config?.portal?.enabled), showToolUse: this.shouldDisplayToolUse, nativeStatusText: initialNativeStatusText }),
                        accountId: this.deps.accountId,
                    });
                    if (this.isStaleCreate(epoch)) {
                        log.info('ensureCardCreated: stale epoch after createCardEntity, bailing out', {
                            epoch,
                            phase: this.phase,
                        });
                        return;
                    }
                    if (cId) {
                        this.cardKit.cardKitCardId = cId;
                        this.cardKit.originalCardKitCardId = cId;
                        this.cardKit.cardKitSequence = 1;
                        if (initialNativeStatusText !== undefined) {
                            this.lastFlushedNativeStatus = initialNativeStatusText;
                        }
                        this.disposeShutdownHook = (0, shutdown_hooks_1.registerShutdownHook)(`streaming-card:${cId}`, () => this.abortCard({ isRestartShutdown: true }));
                        log.info('created CardKit entity', {
                            cardId: cId,
                            initialSequence: this.cardKit.cardKitSequence,
                        });
                        // Step 2: Send IM message referencing card_id
                        const result = await (0, cardkit_1.sendCardByCardId)({
                            cfg: this.deps.cfg,
                            to: this.deps.chatId,
                            cardId: cId,
                            replyToMessageId: this.deps.replyToMessageId,
                            replyInThread: this.deps.replyInThread,
                            accountId: this.deps.accountId,
                        });
                        if (this.isStaleCreate(epoch)) {
                            log.info('ensureCardCreated: stale epoch after sendCardByCardId, bailing out', {
                                epoch,
                                phase: this.phase,
                            });
                            this.disposeShutdownHook?.();
                            this.disposeShutdownHook = null;
                            return;
                        }
                        this.cardKit.cardMessageId = result.messageId;
                        this.queueFeedbackDraft();
                        this.flush.setCardMessageReady(true);
                        if (!this.transition('streaming', 'ensureCardCreated.cardkit')) {
                            this.disposeShutdownHook?.();
                            this.disposeShutdownHook = null;
                            return;
                        }
                        log.info('sent CardKit card', { messageId: result.messageId });
                    }
                    else {
                        throw new Error('card.create returned empty card_id');
                    }
                }
                catch (cardKitErr) {
                    if (this.isStaleCreate(epoch))
                        return;
                    if (this.guard.terminate('ensureCardCreated.cardkitFlow', cardKitErr)) {
                        return;
                    }
                    // CardKit flow failed — fall back to regular IM card
                    const apiDetail = extractApiDetail(cardKitErr);
                    log.warn('CardKit flow failed, falling back to IM', { apiDetail });
                    this.cardKit.cardKitCardId = null;
                    this.stopNativeHeartbeat();
                    this.cardKit.originalCardKitCardId = null;
                    const fallbackCard = (0, builder_1.buildCardContent)('streaming', {
                        forwardFeedback: Boolean(this.deps.feedback?.config?.portal?.enabled),
                        showToolUse: this.shouldDisplayToolUse,
                    });
                    const result = await (0, send_1.sendCardFeishu)({
                        cfg: this.deps.cfg,
                        to: this.deps.chatId,
                        card: fallbackCard,
                        replyToMessageId: this.deps.replyToMessageId,
                        replyInThread: this.deps.replyInThread,
                        accountId: this.deps.accountId,
                    });
                    if (this.isStaleCreate(epoch)) {
                        log.info('ensureCardCreated: stale epoch after IM fallback send, bailing out', {
                            epoch,
                            phase: this.phase,
                        });
                        return;
                    }
                    this.cardKit.cardMessageId = result.messageId;
                    this.queueFeedbackDraft();
                    this.flush.setCardMessageReady(true);
                    if (!this.transition('streaming', 'ensureCardCreated.imFallback')) {
                        return;
                    }
                    log.info('sent fallback IM card', { messageId: result.messageId });
                }
            }
            catch (err) {
                if (this.isStaleCreate(epoch))
                    return;
                if (this.guard.terminate('ensureCardCreated.outer', err)) {
                    return;
                }
                log.warn('thinking card failed, falling back to static', {
                    error: String(err),
                });
                this.transition('creation_failed', 'ensureCardCreated.outer', 'creation_failed');
            }
        })();
        await this.cardCreationPromise;
    }
    // ------------------------------------------------------------------
    // Internal: flush
    // ------------------------------------------------------------------
    async performFlush() {
        if (this.deliverySuppressed || !this.cardKit.cardMessageId || this.isTerminalPhase)
            return;
        // v2 CardKit 卡片不能走 IM patch，如果流式 CardKit 已禁用但 originalCardKitCardId
        // 仍在，说明卡片是通过 CardKit 发的——跳过中间态更新，等终态用 originalCardKitCardId 收尾
        if (!this.cardKit.cardKitCardId && this.cardKit.originalCardKitCardId) {
            log.debug('performFlush: skipping (CardKit streaming disabled, awaiting final update)');
            return;
        }
        log.debug('flushCardUpdate: enter', {
            seq: this.cardKit.cardKitSequence,
            isCardKit: !!this.cardKit.cardKitCardId,
        });
        try {
            const displayText = this.buildDisplayText(!this.cardKit.cardKitCardId);
            // 流式中间帧使用同步 resolveImages（不等待异步上传）
            const resolvedText = this.imageResolver.resolveImages(displayText);
            if (this.cardKit.cardKitCardId) {
                const optimizedText = (0, markdown_style_1.optimizeMarkdownStyle)(resolvedText);
                const toolUseRevision = this.toolUsePanelRevision;
                if (toolUseRevision > this.lastFlushedToolUsePanelRevision) {
                    const flushDisplay = this.computeToolUseDisplay();
                    const card = (0, builder_1.buildStreamingPreAnswerCard)({
                        steps: flushDisplay?.steps,
                        titleSuffix: this.computeToolUseTitleSuffix(flushDisplay),
                        elapsedMs: this.visibleToolUseElapsedMs,
                        showToolUse: this.shouldDisplayToolUse,
                        collapseToolUse: this.deps.nativeProgress === true,
                        streamingText: optimizedText,
                        nativeStatusText: this.deps.nativeProgress === true ? this.buildNativeProgressText() : undefined,
                    });
                    const prevSeq = this.cardKit.cardKitSequence;
                    this.cardKit.cardKitSequence += 1;
                    log.debug('flushCardUpdate: tool panel seq bump', {
                        seqBefore: prevSeq,
                        seqAfter: this.cardKit.cardKitSequence,
                        toolUseRevision,
                    });
                    const panel = card.body.elements.find((element) => element.element_id === builder_1.TOOL_PANEL_ELEMENT_ID);
                    if (panel) await (0, cardkit_1.updateCardKitElement)({
                        cfg: this.deps.cfg, cardId: this.cardKit.cardKitCardId,
                        elementId: builder_1.TOOL_PANEL_ELEMENT_ID, element: panel,
                        sequence: this.cardKit.cardKitSequence, accountId: this.deps.accountId,
                    });
                    this.lastFlushedToolUsePanelRevision = toolUseRevision;
                    this.lastToolUseStatusUpdateTime = Date.now();
                    this.cancelPendingToolUseStatusUpdate();
                    if (this.toolUsePanelRevision > toolUseRevision) {
                        this.schedulePendingToolUseStatusUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS);
                    }
                }
                if (this.deps.nativeProgress === true) {
                    const status = this.buildNativeProgressText();
                    if (status !== this.lastFlushedNativeStatus) {
                        this.cardKit.cardKitSequence += 1;
                        await (0, cardkit_1.updateCardKitElement)({
                            cfg: this.deps.cfg, cardId: this.cardKit.cardKitCardId,
                            elementId: builder_1.NATIVE_STATUS_ELEMENT_ID,
                            element: { tag: 'markdown', content: status || ' ', element_id: builder_1.NATIVE_STATUS_ELEMENT_ID },
                            sequence: this.cardKit.cardKitSequence, accountId: this.deps.accountId,
                        });
                        this.lastFlushedNativeStatus = status;
                    }
                }
                if (resolvedText !== this.text.lastFlushedText) {
                    const updateStreamingElement = async () => {
                        const prevUpdateSeq = this.cardKit.cardKitSequence;
                        this.cardKit.cardKitSequence += 1;
                        log.debug('flushCardUpdate: streaming element update via cardElement.update', {
                            seqBefore: prevUpdateSeq,
                            seqAfter: this.cardKit.cardKitSequence,
                        });
                        await (0, cardkit_1.updateCardKitElement)({
                            cfg: this.deps.cfg,
                            cardId: this.cardKit.cardKitCardId,
                            elementId: builder_1.STREAMING_ELEMENT_ID,
                            element: {
                                tag: 'markdown',
                                content: optimizedText || ' ',
                                text_align: 'left',
                                text_size: 'normal_v2',
                                margin: '0px 0px 0px 0px',
                                element_id: builder_1.STREAMING_ELEMENT_ID,
                            },
                            sequence: this.cardKit.cardKitSequence,
                            accountId: this.deps.accountId,
                        });
                    };
                    if (this.cardKit.streamingModeClosed) {
                        await updateStreamingElement();
                    }
                    else {
                        const prevSeq = this.cardKit.cardKitSequence;
                        this.cardKit.cardKitSequence += 1;
                        log.debug('flushCardUpdate: answer seq bump', {
                            seqBefore: prevSeq,
                            seqAfter: this.cardKit.cardKitSequence,
                        });
                        try {
                            await (0, cardkit_1.streamCardContent)({
                                cfg: this.deps.cfg,
                                cardId: this.cardKit.cardKitCardId,
                                elementId: builder_1.STREAMING_ELEMENT_ID,
                                content: optimizedText,
                                sequence: this.cardKit.cardKitSequence,
                                accountId: this.deps.accountId,
                            });
                        }
                        catch (streamErr) {
                            if ((0, api_error_1.extractLarkApiCode)(streamErr) !== 300309) {
                                throw streamErr;
                            }
                            this.cardKit.streamingModeClosed = true;
                            log.info('flushCardUpdate: streaming mode closed by Feishu (300309), switching streaming_content updates to cardElement.update while keeping live progress active', {
                                seq: this.cardKit.cardKitSequence,
                            });
                            await updateStreamingElement();
                        }
                    }
                    this.text.lastFlushedText = resolvedText;
                }
                this.consecutiveStreamTransportFailures = 0;
            }
            else {
                log.debug('flushCardUpdate: IM patch fallback');
                const flushDisplay = this.computeToolUseDisplay();
                const card = (0, builder_1.buildCardContent)('streaming', {
                    forwardFeedback: Boolean(this.deps.feedback?.config?.portal?.enabled),
                    text: this.reasoning.isReasoningPhase ? '' : resolvedText,
                    reasoningText: this.reasoning.isReasoningPhase ? this.reasoning.accumulatedReasoningText : undefined,
                    toolUseSteps: flushDisplay?.steps,
                    toolUseTitleSuffix: this.computeToolUseTitleSuffix(flushDisplay),
                    showToolUse: this.shouldDisplayToolUse,
                });
                await (0, send_1.updateCardFeishu)({
                    cfg: this.deps.cfg,
                    messageId: this.cardKit.cardMessageId,
                    card: card,
                    accountId: this.deps.accountId,
                });
            }
        }
        catch (err) {
            if (this.guard.terminate('flushCardUpdate', err))
                return;
            const apiCode = (0, api_error_1.extractLarkApiCode)(err);
            // CardKit streaming is closed by Feishu after its fixed lifetime.
            // Preserve the backing card ID so terminal card.update can still
            // deliver the real answer; IM patch cannot update a CardKit card.
            if (apiCode === 300309) {
                log.info('flushCardUpdate: streaming mode already closed (300309), awaiting terminal card update', {
                    seq: this.cardKit.cardKitSequence,
                });
                this.cardKit.cardKitCardId = null;
                this.stopNativeHeartbeat();
                return;
            }
            // 速率限制（230020）— 跳过此帧，不降级
            if ((0, card_error_1.isCardRateLimitError)(err)) {
                log.info('flushCardUpdate: rate limited (230020), skipping', {
                    seq: this.cardKit.cardKitSequence,
                });
                if (this.toolUsePanelRevision > this.lastFlushedToolUsePanelRevision) {
                    this.schedulePendingToolUseStatusUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS);
                }
                return;
            }
            // 卡片表格数超出飞书限制（230099/11310）— 禁用 CardKit 流式，
            // 保留 originalCardKitCardId 供 onIdle 做最终 CardKit 更新
            if ((0, card_error_1.isCardTableLimitError)(err)) {
                log.warn('flushCardUpdate: card table limit exceeded (230099/11310), disabling CardKit streaming', {
                    seq: this.cardKit.cardKitSequence,
                });
                this.cardKit.cardKitCardId = null;
                this.stopNativeHeartbeat();
                return;
            }
            // 底层传输/TLS 瞬态错误（如 proxy EPROTO、连接重置、502/503/504）—
            // 跳过此帧，避免单次网络抖动永久关闭流式更新；仅连续失败达阈值后才暂停中间态更新。
            if ((0, card_error_1.isTransientTransportError)(err) && this.cardKit.cardKitCardId) {
                this.consecutiveStreamTransportFailures += 1;
                const apiDetail = extractApiDetail(err);
                log.warn('flushCardUpdate: transient transport error, skipping frame', {
                    seq: this.cardKit.cardKitSequence,
                    consecutiveFailures: this.consecutiveStreamTransportFailures,
                    apiDetail,
                });
                if (this.consecutiveStreamTransportFailures >= MAX_CONSECUTIVE_STREAM_TRANSPORT_FAILURES) {
                    log.warn('flushCardUpdate: consecutive transient transport failures reached threshold, suspending CardKit streaming until terminal update', {
                        seq: this.cardKit.cardKitSequence,
                        consecutiveFailures: this.consecutiveStreamTransportFailures,
                    });
                    this.cardKit.cardKitCardId = null;
                    this.stopNativeHeartbeat();
                    return;
                }
                if (this.toolUsePanelRevision > this.lastFlushedToolUsePanelRevision) {
                    this.schedulePendingToolUseStatusUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS);
                }
                return;
            }
            const apiDetail = extractApiDetail(err);
            log.error('card stream update failed', {
                apiCode,
                seq: this.cardKit.cardKitSequence,
                apiDetail,
            });
            if (this.cardKit.cardKitCardId) {
                log.warn('disabling CardKit streaming, falling back to im.message.patch');
                this.cardKit.cardKitCardId = null;
                this.stopNativeHeartbeat();
            }
        }
    }
    buildDisplayText(includeNativeStatus = true) {
        const progressDisplay = this.deps.progressDisplay !== 'off' && this.progress.completedText
            ? `🧭 **实时排查进度**\n\n${this.progress.completedText}`
            : '';
        const answerDisplay = this.text.accumulatedText;
        const nativeDisplay = includeNativeStatus ? this.buildNativeProgressText() : '';
        const combinedProgress = [nativeDisplay, progressDisplay].filter(Boolean).join('\n\n');
        if (!combinedProgress)
            return answerDisplay;
        return answerDisplay ? `${combinedProgress}\n\n---\n\n${answerDisplay}` : combinedProgress;
    }
    async throttledCardUpdate() {
        if (this.guard.shouldSkip('throttledCardUpdate'))
            return;
        const throttleMs = this.cardKit.cardKitCardId && !this.cardKit.streamingModeClosed
            ? reply_dispatcher_types_1.THROTTLE_CONSTANTS.CARDKIT_MS
            : reply_dispatcher_types_1.THROTTLE_CONSTANTS.PATCH_MS;
        await this.flush.throttledUpdate(throttleMs);
    }
    // ---- Tool-use status streaming (pre-answer phase) ----
    lastToolUseStatusUpdateTime = 0;
    pendingToolUseStatusTimer = null;
    toolUsePanelRevision = 0;
    lastFlushedToolUsePanelRevision = 0;
    cancelPendingToolUseStatusUpdate() {
        if (!this.pendingToolUseStatusTimer)
            return;
        clearTimeout(this.pendingToolUseStatusTimer);
        this.pendingToolUseStatusTimer = null;
    }
    schedulePendingToolUseStatusUpdate(delayMs) {
        if (this.pendingToolUseStatusTimer || this.isTerminalPhase)
            return;
        this.pendingToolUseStatusTimer = setTimeout(() => {
            this.pendingToolUseStatusTimer = null;
            void this.flush.flush();
        }, Math.max(0, delayMs));
    }
    async throttledToolUseStatusUpdate() {
        if (!this.cardKit.cardKitCardId)
            return;
        this.toolUsePanelRevision += 1;
        const now = Date.now();
        const elapsed = now - this.lastToolUseStatusUpdateTime;
        if (elapsed < reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS) {
            this.schedulePendingToolUseStatusUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS - elapsed);
            return;
        }
        this.cancelPendingToolUseStatusUpdate();
        await this.flush.flush();
    }
    // ------------------------------------------------------------------
    // Internal: lifecycle helpers
    // ------------------------------------------------------------------
    finalizeCard(source, reason) {
        this.transition('completed', source, reason);
    }
    get transportRetryDelaysMs() {
        return Array.isArray(this.deps.transportRetryDelaysMs)
            ? this.deps.transportRetryDelaysMs
            : DEFAULT_TRANSPORT_RETRY_DELAYS_MS;
    }
    async runWithTransientTransportRetry(label, fn) {
        const delays = this.transportRetryDelaysMs;
        let attempt = 0;
        while (true) {
            try {
                return await fn(attempt);
            }
            catch (err) {
                if (this.guard.terminate(label, err)) {
                    throw err;
                }
                if (!(0, card_error_1.isTransientTransportError)(err) || attempt >= delays.length) {
                    throw err;
                }
                const delayMs = Math.max(0, Number(delays[attempt]) || 0);
                attempt += 1;
                log.warn(`${label}: transient transport error, retrying`, {
                    attempt,
                    maxRetries: delays.length,
                    delayMs,
                    error: extractApiDetail(err),
                });
                if (delayMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                }
            }
        }
    }
    async closeStreamingMode(cardId, label) {
        if (this.cardKit.streamingModeClosed) {
            log.debug(`${label}: skipping closeStreamingMode (already closed by Feishu)`, {
                cardId,
                sequence: this.cardKit.cardKitSequence,
            });
            return;
        }
        await this.runWithTransientTransportRetry(`${label}.closeStreamingMode`, async (attempt) => {
            const seqBeforeClose = this.cardKit.cardKitSequence;
            this.cardKit.cardKitSequence += 1;
            log.info(`${label}: closing streaming mode`, {
                seqBefore: seqBeforeClose,
                seqAfter: this.cardKit.cardKitSequence,
                ...(attempt > 0 ? { retryAttempt: attempt } : {}),
            });
            try {
                await (0, cardkit_1.setCardStreamingMode)({
                    cfg: this.deps.cfg,
                    cardId,
                    streamingMode: false,
                    sequence: this.cardKit.cardKitSequence,
                    accountId: this.deps.accountId,
                });
                this.cardKit.streamingModeClosed = true;
            }
            catch (err) {
                const apiCode = (0, api_error_1.extractLarkApiCode)(err);
                if (apiCode !== 300309)
                    throw err;
                this.cardKit.streamingModeClosed = true;
                log.info(`${label}: streaming mode was already closed by Feishu`, {
                    apiCode,
                    sequence: this.cardKit.cardKitSequence,
                });
            }
        });
    }
    /**
     * Close streaming mode then update card content (shared by onError and abortCard).
     */
    async closeStreamingAndUpdate(cardId, card, label) {
        try {
            await this.closeStreamingMode(cardId, label);
        }
        catch (closeErr) {
            if (this.guard.terminate(`${label}.closeStreamingMode`, closeErr)) {
                return;
            }
            log.warn(`${label}: closeStreamingMode failed, continuing to card update`, {
                cardId,
                error: extractApiDetail(closeErr),
            });
        }
        await this.runWithTransientTransportRetry(`${label}.updateCard`, async (attempt) => {
            const seqBeforeUpdate = this.cardKit.cardKitSequence;
            this.cardKit.cardKitSequence += 1;
            log.info(`${label}: updating card`, {
                seqBefore: seqBeforeUpdate,
                seqAfter: this.cardKit.cardKitSequence,
                ...(attempt > 0 ? { retryAttempt: attempt } : {}),
            });
            await (0, cardkit_1.updateCardKitCard)({
                cfg: this.deps.cfg,
                cardId,
                card: (0, builder_1.toCardKit2)(card),
                sequence: this.cardKit.cardKitSequence,
                accountId: this.deps.accountId,
            });
        });
    }
}
// ---------------------------------------------------------------------------
// Error detail extraction helpers (replacing `any` casts)
// ---------------------------------------------------------------------------
/**
 * 终态卡片的正文和 reasoning 都会被飞书按 markdown 渲染，
 * 因此两者都要先做图片替换与表格降级，避免再次撞到 230099/11310。
 */
function prepareTerminalCardContent(content, imageResolver, tableLimit = card_error_1.FEISHU_CARD_TABLE_LIMIT) {
    const resolvedReasoningText = content.reasoningText ? imageResolver.resolveImages(content.reasoningText) : undefined;
    const resolvedText = imageResolver.resolveImages(content.text);
    const sanitizedSegments = (0, card_error_1.sanitizeTextSegmentsForCard)(resolvedReasoningText ? [resolvedReasoningText, resolvedText] : [resolvedText], tableLimit);
    if (resolvedReasoningText) {
        return {
            reasoningText: sanitizedSegments[0],
            text: sanitizedSegments[1],
        };
    }
    return { text: sanitizedSegments[0] };
}
function extractApiDetail(err) {
    if (!err || typeof err !== 'object')
        return String(err);
    const e = err;
    return e.response?.data ? JSON.stringify(e.response.data) : String(err);
}

export {
  routeAgentEventToActiveController,
  resolveActiveController,
  routeAgentEndToActiveController,
  routeLlmMetricsToActiveController,
  routeToolHookToActiveController,
  routePreToolAssistantMessageToActiveController,
  _registerActiveControllerForTesting,
  _unregisterActiveControllerForTesting,
  _bindControllerRunForTesting,
  _resetActiveControllerRegistryForTesting,
  prepareTerminalCardContent,
  StreamingCardController,
};
