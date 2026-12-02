// @ts-nocheck
export interface ToolUseTraceStep {
  id: string;
  seq: number;
  toolName: string;
  toolCallId?: string;
  runId?: string;
  source?: 'hook' | 'direct' | 'public' | 'legacy';
  params?: Record<string, unknown>;
  result?: unknown;
  error?: string;
  durationMs?: number;
  status: 'running' | 'success' | 'error';
  startedAt: number;
  finishedAt?: number;
}

import * as reasoning_utils_1 from './reasoning-utils.js';
/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Runtime store for structured tool-use steps.
 *
 * Every streaming-card controller owns one opaque trace key.  Session keys are
 * deliberately not used as storage keys: one logical session may have
 * overlapping turns, and Codex may expose different context and sandbox
 * session keys for the same run.
 */
const TRACE_TTL_MS = 30 * 60 * 1000;
const MAX_SESSION_TRACES = 128;
const MAX_STEPS_PER_SESSION = 256;
const GENERIC_STRING_LIMIT = 512;
const RESULT_STRING_LIMIT = 1024;
const COMMAND_STRING_LIMIT = 4096;
const PATH_STRING_LIMIT = 2048;
const BARE_AUTH_SECRET_RE = /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+\/-]{8,})/gi;
const COLON_SECRET_RE = /(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|app[-_]?secret|password|passwd|secret|credential)\b\s*:\s*)[^\r\n]*/gi;
const JSON_SECRET_RE = /(["'](?:authorization|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|app[-_]?secret|password|passwd|secret|credential)["']\s*:\s*)(["'])(.*?)(\2)/gi;
const MAX_STALE_RUN_IDS_PER_TRACE = 16;
const traceRuns = new Map();
const staleRunIdsByTrace = new Map();
let nextTraceKey = 1;
/** Shared source-precedence key for native progress and the tool timeline. */
function normalizeToolLifecycleFamily(name) {
    const normalized = typeof name === 'string' ? name.trim().toLowerCase() : '';
    const builtin = normalized.replace(/^(?:functions|tools)\./, '');
    if (['exec', 'exec_command', 'exec-command', 'bash', 'shell', 'commandexecution', 'command_execution', 'run_command', 'run-command'].includes(builtin))
        return 'command';
    if (['apply_patch', 'apply-patch', 'filechange', 'file_change'].includes(builtin))
        return 'patch';
    if (['web_search', 'websearch', 'web-search'].includes(builtin))
        return 'web';
    // Keep unknown namespaces intact: unrelated MCP tools must not collapse
    // merely because their names happen to have the same final segment.
    return normalized;
}
function startToolUseTraceRun(_legacyKey?: any, _options?: any) {
    pruneTraceStore();
    const traceKey = `feishu-card-trace:${Date.now().toString(36)}:${nextTraceKey}`;
    nextTraceKey += 1;
    traceRuns.set(traceKey, {
        nextSeq: 1,
        updatedAt: Date.now(),
        steps: [],
        currentRunId: undefined,
        staleRunIds: new Set(),
        currentAttemptEpoch: 0,
        attempts: new Map([[0, { runId: undefined, publicLifecycleFamilies: new Set() }]]),
    });
    return traceKey;
}
function clearToolUseTraceRun(traceKey) {
    if (!traceKey)
        return;
    rememberRunIds(traceKey, traceRuns.get(traceKey));
    traceRuns.delete(traceKey);
}
// Called only after the card registry authenticates a replacement llm_input.
// Keep completed rows while refusing delayed events from its old host run.
function beginToolUseTraceAttempt(traceKey, runId, attemptEpoch) {
    const state = traceRuns.get(traceKey);
    const epoch = attemptEpoch ?? ((state?.currentAttemptEpoch ?? 0) + 1);
    if (!state || !runId || !Number.isSafeInteger(epoch) || epoch < state.currentAttemptEpoch ||
        state.staleRunIds?.has(runId))
        return false;
    const existing = state.attempts.get(epoch);
    if (existing && epoch !== 0 && existing.runId !== runId)
        return false;
    if (state.currentRunId && state.currentRunId !== runId)
        state.staleRunIds.add(state.currentRunId);
    state.currentRunId = runId;
    state.currentAttemptEpoch = epoch;
    if (!existing)
        state.attempts.set(epoch, { runId, publicLifecycleFamilies: new Set() });
    else
        existing.runId = runId;
    // An attempt holds only its run and bounded tool-family keys. Preserve old
    // epochs for queued events without retaining an unbounded retry history.
    while (state.attempts.size > MAX_STEPS_PER_SESSION)
        state.attempts.delete(state.attempts.keys().next().value);
    return true;
}
function resolveTraceAttempt(state, runId, epoch) {
    const attemptEpoch = epoch ?? state.currentAttemptEpoch;
    const attempt = state.attempts.get(attemptEpoch);
    if (!attempt || (epoch !== undefined && attempt.runId && runId && attempt.runId !== runId))
        return undefined;
    if (runId && state.staleRunIds.has(runId) &&
        !(epoch !== undefined && attempt.runId === runId))
        return undefined;
    return { attempt, attemptEpoch };
}
function hasToolUseTraceRun(traceKey) {
    if (!traceKey)
        return false;
    return traceRuns.has(traceKey);
}
function recordToolUseStart(params) {
    const { traceKey, toolName, toolParams, toolCallId, runId, source = 'legacy', attemptEpoch: requestedEpoch } = params;
    if (!traceKey || !toolName)
        return;
    pruneTraceStore();
    const state = traceRuns.get(traceKey);
    if (!state)
        return;
    const scoped = resolveTraceAttempt(state, runId, requestedEpoch);
    if (!scoped)
        return;
    const { attempt, attemptEpoch } = scoped;
    const family = normalizeToolLifecycleFamily(toolName);
    if (source === 'public') {
        const firstPublicLifecycle = attempt.publicLifecycleFamilies.size === 0;
        attempt.publicLifecycleFamilies.add(family);
        // Only the same native tool family is a possible hook/direct shadow.
        // A run may mix public command items with hook-only sleep, image or
        // collaboration tools; those independent lifecycles must stay visible.
        state.steps = state.steps.filter((step) => step.attemptEpoch !== attemptEpoch || step.source === 'public' ||
            normalizeToolLifecycleFamily(step.toolName) !== family);
        if (firstPublicLifecycle) {
            attempt.runId = runId ?? state.steps.findLast((step) => step.source === 'public')?.runId ?? attempt.runId;
        }
    }
    else if (attempt.publicLifecycleFamilies.has(family)) {
        return;
    }
    const now = Date.now();
    const sanitizedParams = sanitizeToolParams(toolName, toolParams);
    if (toolCallId) {
        const existingIndex = findToolCallStepIndex(state.steps, toolCallId, attemptEpoch);
        if (existingIndex >= 0) {
            const step = state.steps[existingIndex];
            if (!step)
                return;
            if (runId) {
                if (attempt.runId !== undefined && attempt.runId !== runId)
                    return;
                if (step.runId && step.runId !== runId)
                    return;
                attempt.runId ??= runId;
                step.runId ??= runId;
            }
            if (!step.params && sanitizedParams) {
                step.params = sanitizedParams;
            }
            state.updatedAt = now;
            return;
        }
    }
    if (runId) {
        if (attempt.runId === undefined) {
            // A late hook from an older run must not bind a new direct trace.
            if (state.steps.length > 0)
                return;
            attempt.runId = runId;
        }
        else if (attempt.runId !== runId) {
            return;
        }
    }
    if (state.steps.length >= MAX_STEPS_PER_SESSION) {
        state.steps.splice(0, state.steps.length - MAX_STEPS_PER_SESSION + 1);
    }
    state.steps.push({
        id: `${state.nextSeq}`,
        seq: state.nextSeq,
        toolName,
        toolCallId: toolCallId || undefined,
        runId: runId || undefined,
        source,
        attemptEpoch,
        params: sanitizedParams,
        status: 'running',
        startedAt: now,
    });
    state.nextSeq += 1;
    state.updatedAt = now;
}
function recordToolUseEnd(params) {
    const { traceKey, toolName, toolParams, toolCallId, runId, result, error, durationMs, source = 'legacy', attemptEpoch: requestedEpoch } = params;
    if (!traceKey || !toolName)
        return false;
    pruneTraceStore();
    const state = traceRuns.get(traceKey);
    if (!state)
        return false;
    const scoped = resolveTraceAttempt(state, runId, requestedEpoch);
    if (!scoped)
        return false;
    const { attempt, attemptEpoch } = scoped;
    const family = normalizeToolLifecycleFamily(toolName);
    if (source === 'public') {
        const firstPublicLifecycle = attempt.publicLifecycleFamilies.size === 0;
        const exactShadow = toolCallId
            ? state.steps.find((step) => step.toolCallId === toolCallId && step.attemptEpoch === attemptEpoch && step.source !== 'public')
            : undefined;
        attempt.publicLifecycleFamilies.add(family);
        state.steps = state.steps.filter((step) => step.attemptEpoch !== attemptEpoch || step.source === 'public' ||
            normalizeToolLifecycleFamily(step.toolName) !== family);
        if (exactShadow && !state.steps.some((step) => step.toolCallId === toolCallId && step.attemptEpoch === attemptEpoch)) {
            exactShadow.source = 'public';
            state.steps.push(exactShadow);
        }
        if (firstPublicLifecycle) {
            attempt.runId = runId ?? state.steps.findLast((step) => step.source === 'public')?.runId ?? attempt.runId;
        }
    }
    else if (attempt.publicLifecycleFamilies.has(family)) {
        // A same-family global callback after the public terminal is an
        // expected shadow; unrelated hook-only tools still need their result.
        return true;
    }
    const now = Date.now();
    const sanitizedParams = sanitizeToolParams(toolName, toolParams);
    // Correlate terminal events only by an exact call ID. Name/parameter
    // matching can attach one result to the wrong row when identical MCP
    // calls run concurrently; an honest unavailable status is safer.
    const stepIndex = toolCallId ? findToolCallStepIndex(state.steps, toolCallId, attemptEpoch) : -1;
    if (stepIndex < 0)
        return false;
    const step = state.steps[stepIndex];
    if (!step)
        return false;
    if (runId) {
        // A safely correlated call may still carry two run identifiers from
        // different SDK event sources. Preserve the start-side identity; old
        // executions remain protected by staleRunIds above.
        attempt.runId ??= runId;
        step.runId ??= runId;
    }
    const sanitizedResult = sanitizeToolResult(toolName, result);
    const sanitizedError = error
        ? (0, reasoning_utils_1.truncateText)(sanitizeTraceString(String(error), { source: 'result', key: 'error' }), 160)
        : undefined;
    if (step.status !== 'running') {
        // Global after_tool_call may report a nominal success before a more
        // authoritative direct command terminal event arrives. Never let the
        // earlier duplicate hide a later non-zero/failed terminal result.
        if (sanitizedError) {
            step.status = 'error';
            step.result = sanitizedResult ?? step.result;
            step.error = sanitizedError;
            step.durationMs = durationMs ?? step.durationMs;
            step.finishedAt = now;
            state.updatedAt = now;
            return true;
        }
        step.result ??= sanitizedResult;
        step.error ??= sanitizedError;
        step.durationMs ??= durationMs;
        state.updatedAt = now;
        return true;
    }
    step.toolCallId ??= toolCallId || undefined;
    step.status = error ? 'error' : 'success';
    step.result = sanitizedResult;
    step.error = sanitizedError;
    step.durationMs = durationMs;
    step.finishedAt = now;
    if (!step.params && sanitizedParams) {
        step.params = sanitizedParams;
    }
    state.updatedAt = now;
    return true;
}
const DEFAULT_UNMATCHED_TOOL_STATUS_ERROR = 'tool status not synchronized before completion';

function finalizeToolUseTraceRun(traceKey?: any, options?: { error?: string; markYieldAsSuccess?: boolean } | any) {
    if (!traceKey)
        return 0;
    const state = traceRuns.get(traceKey);
    if (!state)
        return 0;
    const fallbackError =
        typeof options?.error === 'string' && options.error.trim()
            ? options.error.trim()
            : DEFAULT_UNMATCHED_TOOL_STATUS_ERROR;
    const markYieldAsSuccess = options?.markYieldAsSuccess === true;
    const now = Date.now();
    let finalized = 0;
    for (const step of state.steps) {
        if (step.status !== 'running')
            continue;
        const normalizedTool = (0, reasoning_utils_1.normalizeToolName)(step.toolName ?? '');
        if (markYieldAsSuccess && normalizedTool === 'sessions_yield') {
            step.status = 'success';
            step.error = undefined;
        }
        else {
            step.status = 'error';
            step.error = fallbackError;
        }
        step.finishedAt = now;
        step.durationMs ??= Math.max(0, now - step.startedAt);
        finalized += 1;
    }
    if (finalized > 0)
        state.updatedAt = now;
    return finalized;
}
function getToolUseTraceSteps(traceKey?: any): ToolUseTraceStep[] {
    if (!traceKey)
        return [];
    const state = traceRuns.get(traceKey);
    if (!state)
        return [];
    if (Date.now() - state.updatedAt > TRACE_TTL_MS) {
        traceRuns.delete(traceKey);
        return [];
    }
    // Running is an event state, not a wall-clock inference. Only a real
    // terminal event may claim timeout; normal task finalization closes any
    // unmatched starts with an explicit status-sync error.
    return state.steps.map((step) => ({ ...step }));
}
function findToolCallStepIndex(steps, toolCallId, attemptEpoch) {
    for (let index = steps.length - 1; index >= 0; index -= 1) {
        if (steps[index]?.toolCallId === toolCallId && (attemptEpoch === undefined || steps[index]?.attemptEpoch === attemptEpoch))
            return index;
    }
    return -1;
}
function pruneTraceStore() {
    const now = Date.now();
    for (const [traceKey, tombstone] of staleRunIdsByTrace) {
        if (now - tombstone.updatedAt > TRACE_TTL_MS)
            staleRunIdsByTrace.delete(traceKey);
    }
    if (staleRunIdsByTrace.size > MAX_SESSION_TRACES) {
        const overflow = staleRunIdsByTrace.size - MAX_SESSION_TRACES;
        const oldest = [...staleRunIdsByTrace.entries()]
            .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
            .slice(0, overflow);
        for (const [traceKey] of oldest)
            staleRunIdsByTrace.delete(traceKey);
    }
    for (const [traceKey, state] of traceRuns) {
        if (now - state.updatedAt > TRACE_TTL_MS) {
            traceRuns.delete(traceKey);
        }
    }
    if (traceRuns.size <= MAX_SESSION_TRACES)
        return;
    const overflow = traceRuns.size - MAX_SESSION_TRACES;
    const entries = [...traceRuns.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [traceKey] of entries.slice(0, overflow)) {
        traceRuns.delete(traceKey);
    }
}
function rememberRunIds(traceKey, state) {
    if (!state)
        return;
    const known = new Set(staleRunIdsByTrace.get(traceKey)?.runIds ?? []);
    if (state.currentRunId)
        known.add(state.currentRunId);
    for (const step of state.steps) {
        if (step.runId)
            known.add(step.runId);
    }
    if (known.size === 0)
        return;
    staleRunIdsByTrace.set(traceKey, {
        updatedAt: Date.now(),
        runIds: [...known].slice(-MAX_STALE_RUN_IDS_PER_TRACE),
    });
}
function sanitizeToolParams(toolName, toolParams) {
    // Patch bodies are source code, not progress metadata. They can be very
    // large and may contain credentials or proprietary content, so neither
    // global hooks nor direct callbacks persist them in the trace.
    if (isPatchToolName(toolName))
        return undefined;
    return sanitizeTraceValue(toolParams, 0, { source: 'params' });
}
function sanitizeToolResult(toolName, result) {
    if (!isCommandToolName(toolName))
        return sanitizeTraceValue(result, 0, { source: 'result' });
    if (!result || typeof result !== 'object' || Array.isArray(result))
        return undefined;
    const input = result;
    const details = input.details && typeof input.details === 'object' && !Array.isArray(input.details)
        ? input.details
        : {};
    const safe = {};
    for (const key of ['status', 'exitCode', 'durationMs', 'cwd']) {
        const value = input[key] ?? details[key];
        if (typeof value === 'string' || typeof value === 'number' || value === null)
            safe[key] = value;
    }
    if (isPatchToolName(toolName)) {
        const phase = input.phase ?? details.phase;
        if (typeof phase === 'string')
            safe.phase = phase;
        for (const [key, countKey] of [
            ['added', 'addedCount'],
            ['modified', 'modifiedCount'],
            ['deleted', 'deletedCount'],
        ]) {
            const value = input[key] ?? details[key];
            if (Array.isArray(value))
                safe[countKey] = Math.min(value.length, 100000);
        }
    }
    return Object.keys(safe).length > 0
        ? sanitizeTraceValue(safe, 0, { source: 'result' })
        : undefined;
}
function isCommandToolName(toolName) {
    const normalized = (0, reasoning_utils_1.normalizeToolName)(toolName);
    const leaf = normalized.split(/[.:/]/).at(-1) ?? normalized;
    return [
        'exec', 'exec_command', 'exec-command', 'bash', 'shell',
        'command', 'run', 'run_command', 'run-command',
        'apply_patch', 'apply-patch', 'patch',
    ].includes(leaf);
}
function isPatchToolName(toolName) {
    const normalized = (0, reasoning_utils_1.normalizeToolName)(toolName);
    const leaf = normalized.split(/[.:/]/).at(-1) ?? normalized;
    return ['apply_patch', 'apply-patch', 'patch'].includes(leaf);
}
function sanitizeTraceValue(value, depth = 0, context = {}) {
    if (value == null)
        return undefined;
    if (typeof value === 'string') {
        const limit = resolveStringLimit(context);
        return (0, reasoning_utils_1.truncateText)(sanitizeTraceString(value, context), limit);
    }
    if (typeof value === 'number' || typeof value === 'boolean')
        return value;
    if (depth >= 2)
        return '[truncated]';
    if (Array.isArray(value)) {
        return value.slice(0, 8).map((item) => sanitizeTraceValue(item, depth + 1, { source: context.source }));
    }
    if (typeof value === 'object') {
        const input = value;
        const output = {};
        for (const [key, entryValue] of Object.entries(input).slice(0, 12)) {
            output[key] = isSensitiveKey(key)
                ? '[redacted]'
                : sanitizeTraceValue(entryValue, depth + 1, { source: context.source, key });
        }
        return output;
    }
    return (0, reasoning_utils_1.truncateText)(String(value), 180);
}
function sanitizeTraceString(value, context) {
    // Remove URL credentials before storage, even when full path display is enabled.
    const withoutUserInfo = value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/\"'<>]*@/gi, '$1[redacted]@');
    const withoutLoginArgs = withoutUserInfo.replace(/((?:^|[\s\"'`])(?:-u|--user|--proxy-user)(?:=|\s+))(?:(?:\"[^\"]*\")|(?:'[^']*')|[^\s\"'`]+)/g, '$1[redacted]');
    const redactedUrl = redactUrlParams(withoutLoginArgs);
    const redactedAuth = redactedUrl.replace(BARE_AUTH_SECRET_RE, '$1 [redacted]');
    const redactedJson = redactedAuth.replace(JSON_SECRET_RE, '$1$2[redacted]$2');
    const redactedColon = redactedJson.replace(COLON_SECRET_RE, '$1[redacted]');
    return (0, reasoning_utils_1.redactInlineSecrets)(redactedColon);
}
function resolveStringLimit(context) {
    const key = context.key?.toLowerCase() ?? '';
    if (/(?:^|_)(?:command|cmd|script|description|prompt|task)(?:$|_)/.test(key)) {
        return COMMAND_STRING_LIMIT;
    }
    if (/(?:^|_)(?:path|file|url|uri|cwd|folder|dir)(?:$|_)/.test(key)) {
        return PATH_STRING_LIMIT;
    }
    if (context.source === 'result') {
        return RESULT_STRING_LIMIT;
    }
    return GENERIC_STRING_LIMIT;
}
function isCommandLikeKey(key) {
    const normalized = key?.toLowerCase() ?? '';
    return /(?:^|_)(?:command|script)(?:$|_)/.test(normalized);
}
const SENSITIVE_KEY_RE = /secret|token|password|authorization|cookie|api[-_]?key|credential|private[-_]?key|access[-_]?key|database[-_]?url|connection[-_]?string|bearer|signing[-_]?key|encryption[-_]?key|session[-_]?id|client[-_]?secret|auth[-_]?token/i;
function isSensitiveKey(key) {
    return SENSITIVE_KEY_RE.test(key);
}
function redactUrlParams(url) {
    return url.replace(/([?&])((?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|app[-_]?secret|token|password|passwd|secret|credential|key))=[^&#\s]*/gi, '$1$2=[redacted]');
}
/** @internal — test-only helper to reset module-level state between test cases. */
function _resetForTesting(..._args: any[]): void {
    traceRuns.clear();
    staleRunIdsByTrace.clear();
    nextTraceKey = 1;
}

export {
  startToolUseTraceRun,
  clearToolUseTraceRun,
  beginToolUseTraceAttempt,
  hasToolUseTraceRun,
  recordToolUseStart,
  recordToolUseEnd,
  finalizeToolUseTraceRun,
  getToolUseTraceSteps,
  sanitizeTraceValue,
  normalizeToolLifecycleFamily,
  _resetForTesting,
};
