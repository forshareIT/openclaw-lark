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
import * as reasoning_utils_1 from './reasoning-utils.js';
const TRACE_TTL_MS = 30 * 60 * 1000;
const MAX_SESSION_TRACES = 128;
const MAX_STEPS_PER_SESSION = 256;
const GENERIC_STRING_LIMIT = 512;
const RESULT_STRING_LIMIT = 1024;
const COMMAND_STRING_LIMIT = 4096;
const PATH_STRING_LIMIT = 2048;
const BARE_AUTH_SECRET_RE = /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/-]{8,})/gi;
const COLON_SECRET_RE =
  /(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|app[-_]?secret|password|passwd|secret|credential)\b\s*:\s*)[^\r\n]*/gi;
const JSON_SECRET_RE =
  /(["'](?:authorization|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|app[-_]?secret|password|passwd|secret|credential)["']\s*:\s*)(["'])(.*?)(\2)/gi;
const MAX_STALE_RUN_IDS_PER_TRACE = 16;
const traceRuns = new Map();
const staleRunIdsByTrace = new Map();
let nextTraceKey = 1;
function startToolUseTraceRun(_legacySessionKey?: string): string {
  pruneTraceStore();
  const traceKey = _legacySessionKey || `feishu-card-trace:${Date.now().toString(36)}:${nextTraceKey}`;
  nextTraceKey += 1;
  traceRuns.set(traceKey, {
    nextSeq: 1,
    updatedAt: Date.now(),
    steps: [],
    currentRunId: undefined,
    staleRunIds: new Set(),
    publicLifecycleObserved: false,
    legacyCompat: Boolean(_legacySessionKey),
  });
  return traceKey;
}
function clearToolUseTraceRun(traceKey?: string): void {
  if (!traceKey) return;
  rememberRunIds(traceKey, traceRuns.get(traceKey));
  traceRuns.delete(traceKey);
}
function hasToolUseTraceRun(traceKey?: string): boolean {
  if (!traceKey) return false;
  return traceRuns.has(traceKey);
}
function recordToolUseStart(params: any) {
  const { toolName, toolParams, toolCallId, runId, source = 'legacy' } = params;
  const traceKey = params.traceKey ?? params.sessionKey;
  if (!traceKey || !toolName) return;
  pruneTraceStore();
  const state = traceRuns.get(traceKey);
  if (!state) return;
  if (runId && state.staleRunIds?.has(runId)) return;
  if (source === 'public') {
    const firstPublicLifecycle = !state.publicLifecycleObserved;
    state.publicLifecycleObserved = true;
    // Codex exposes the same physical calls through both global hooks and
    // the public tool stream, but the two relays do not share call IDs.
    // Once the exact public lifecycle is present, remove hook shadows and
    // make public IDs authoritative for this trace run. This also closes
    // the failure gap: the native hook relay has no failure callback,
    // while stream=tool always publishes the terminal result.
    state.steps = state.steps.filter((step: any) => step.source === 'public');
    if (firstPublicLifecycle) {
      state.currentRunId = state.steps.findLast((step: any) => step.source === 'public')?.runId;
    }
  } else if (source !== 'public' && state.publicLifecycleObserved) {
    return;
  }
  const now = Date.now();
  const sanitizedParams = sanitizeToolParams(toolName, toolParams);
  if (toolCallId) {
    const existingIndex = findToolCallStepIndex(state.steps, toolCallId);
    if (existingIndex >= 0) {
      const step = state.steps[existingIndex];
      if (!step) return;
      if (runId) {
        if (state.currentRunId !== undefined && state.currentRunId !== runId) return;
        if (step.runId && step.runId !== runId) return;
        state.currentRunId ??= runId;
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
    if (state.currentRunId === undefined) {
      // A late hook from an older run must not bind a new direct trace.
      if (state.steps.length > 0) return;
      state.currentRunId = runId;
    } else if (state.currentRunId !== runId) {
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
    params: sanitizedParams,
    status: 'running',
    startedAt: now,
  });
  state.nextSeq += 1;
  state.updatedAt = now;
}
function recordToolUseEnd(params: any) {
  const { toolName, toolParams, toolCallId, runId, result, error, durationMs, source = 'legacy' } = params;
  const traceKey = params.traceKey ?? params.sessionKey;
  if (!traceKey || !toolName) return false;
  pruneTraceStore();
  const state = traceRuns.get(traceKey);
  if (!state) return false;
  if (runId && state.staleRunIds?.has(runId)) return false;
  if (state.legacyCompat && runId && state.currentRunId !== undefined && state.currentRunId !== runId) {
    return false;
  }
  if (source === 'public') {
    const firstPublicLifecycle = !state.publicLifecycleObserved;
    const exactShadow = toolCallId
      ? state.steps.find((step: any) => step.toolCallId === toolCallId && step.source !== 'public')
      : undefined;
    state.publicLifecycleObserved = true;
    state.steps = state.steps.filter((step: any) => step.source === 'public');
    if (exactShadow && !state.steps.some((step: any) => step.toolCallId === toolCallId)) {
      exactShadow.source = 'public';
      state.steps.push(exactShadow);
    }
    if (firstPublicLifecycle) {
      state.currentRunId = state.steps.findLast((step: any) => step.source === 'public')?.runId;
    }
  } else if (source !== 'public' && state.publicLifecycleObserved) {
    // A global success callback may arrive after the public terminal. It
    // is an expected duplicate, not a correlation failure.
    return true;
  }
  const now = Date.now();
  const sanitizedParams = sanitizeToolParams(toolName, toolParams);
  // Correlate terminal events only by an exact call ID. Name/parameter
  // matching can attach one result to the wrong row when identical MCP
  // calls run concurrently; an honest unavailable status is safer.
  const stepIndex = toolCallId
    ? findToolCallStepIndex(state.steps, toolCallId)
    : state.legacyCompat
      ? findPendingLegacyStepIndex(state.steps, toolName, sanitizedParams)
      : -1;
  if (stepIndex < 0) return false;
  const step = state.steps[stepIndex];
  if (!step) return false;
  if (runId) {
    // A safely correlated call may still carry two run identifiers from
    // different SDK event sources. Preserve the start-side identity; old
    // executions remain protected by staleRunIds above.
    state.currentRunId ??= runId;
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
function finalizeToolUseTraceRun(traceKey: any, error: any = 'tool result status unavailable') {
  if (!traceKey) return 0;
  const state = traceRuns.get(traceKey);
  if (!state) return 0;
  const now = Date.now();
  let finalized = 0;
  for (const step of state.steps) {
    if (step.status !== 'running') continue;
    step.status = 'error';
    step.error = error;
    step.finishedAt = now;
    step.durationMs ??= Math.max(0, now - step.startedAt);
    finalized += 1;
  }
  if (finalized > 0) state.updatedAt = now;
  return finalized;
}
function getToolUseTraceSteps(traceKey?: string): ToolUseTraceStep[] {
  if (!traceKey) return [];
  const state = traceRuns.get(traceKey);
  if (!state) return [];
  if (Date.now() - state.updatedAt > TRACE_TTL_MS) {
    traceRuns.delete(traceKey);
    return [];
  }
  const now = Date.now();
  return state.steps.map((step: any) => {
    if (state.legacyCompat && step.status === 'running' && now - step.startedAt > 5 * 60 * 1000) {
      return { ...step, status: 'error', error: 'timed out', finishedAt: now };
    }
    return { ...step };
  });
}
function fingerprintTraceValue(value: any) {
  if (value == null) return '';
  if (typeof value !== 'object') return String(value);
  return JSON.stringify(sortTraceValue(value));
}
function sortTraceValue(value: any): any {
  if (Array.isArray(value)) return value.map((item: any) => sortTraceValue(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left]: any, [right]: any) => left.localeCompare(right))
        .map(([key, entryValue]: any) => [key, sortTraceValue(entryValue)]),
    );
  }
  return value;
}
function findPendingLegacyStepIndex(steps: any, toolName: any, params: any) {
  const normalizedToolName = reasoning_utils_1.normalizeToolName(toolName);
  const paramsKey = fingerprintTraceValue(params);
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (!step || step.status !== 'running') continue;
    if (reasoning_utils_1.normalizeToolName(step.toolName) !== normalizedToolName) continue;
    if (fingerprintTraceValue(step.params) === paramsKey) return index;
  }
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.status === 'running' && reasoning_utils_1.normalizeToolName(step.toolName) === normalizedToolName)
      return index;
  }
  return -1;
}
function findToolCallStepIndex(steps: any, toolCallId: any) {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index]?.toolCallId === toolCallId) return index;
  }
  return -1;
}
function pruneTraceStore() {
  const now = Date.now();
  for (const [traceKey, tombstone] of staleRunIdsByTrace) {
    if (now - tombstone.updatedAt > TRACE_TTL_MS) staleRunIdsByTrace.delete(traceKey);
  }
  if (staleRunIdsByTrace.size > MAX_SESSION_TRACES) {
    const overflow = staleRunIdsByTrace.size - MAX_SESSION_TRACES;
    const oldest = [...staleRunIdsByTrace.entries()]
      .sort((left: any, right: any) => left[1].updatedAt - right[1].updatedAt)
      .slice(0, overflow);
    for (const [traceKey] of oldest) staleRunIdsByTrace.delete(traceKey);
  }
  for (const [traceKey, state] of traceRuns) {
    if (now - state.updatedAt > TRACE_TTL_MS) {
      traceRuns.delete(traceKey);
    }
  }
  if (traceRuns.size <= MAX_SESSION_TRACES) return;
  const overflow = traceRuns.size - MAX_SESSION_TRACES;
  const entries = [...traceRuns.entries()].sort((a: any, b: any) => a[1].updatedAt - b[1].updatedAt);
  for (const [traceKey] of entries.slice(0, overflow)) {
    traceRuns.delete(traceKey);
  }
}
function rememberRunIds(traceKey: any, state: any) {
  if (!state) return;
  const known = new Set(staleRunIdsByTrace.get(traceKey)?.runIds ?? []);
  if (state.currentRunId) known.add(state.currentRunId);
  for (const step of state.steps) {
    if (step.runId) known.add(step.runId);
  }
  if (known.size === 0) return;
  staleRunIdsByTrace.set(traceKey, {
    updatedAt: Date.now(),
    runIds: [...known].slice(-MAX_STALE_RUN_IDS_PER_TRACE),
  });
}
function sanitizeToolParams(toolName: any, toolParams: any) {
  // Patch bodies are source code, not progress metadata. They can be very
  // large and may contain credentials or proprietary content, so neither
  // global hooks nor direct callbacks persist them in the trace.
  if (isPatchToolName(toolName)) return undefined;
  return sanitizeTraceValue(toolParams, 0, { source: 'params' });
}
function sanitizeToolResult(toolName: any, result: any) {
  if (!isCommandToolName(toolName)) return sanitizeTraceValue(result, 0, { source: 'result' });
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const input = result;
  const details =
    input.details && typeof input.details === 'object' && !Array.isArray(input.details) ? input.details : {};
  const safe: any = {};
  for (const key of ['status', 'exitCode', 'durationMs', 'cwd']) {
    const value = input[key] ?? details[key];
    if (typeof value === 'string' || typeof value === 'number' || value === null) safe[key] = value;
  }
  if (isPatchToolName(toolName)) {
    const phase = input.phase ?? details.phase;
    if (typeof phase === 'string') safe.phase = phase;
    for (const [key, countKey] of [
      ['added', 'addedCount'],
      ['modified', 'modifiedCount'],
      ['deleted', 'deletedCount'],
    ]) {
      const value = input[key] ?? details[key];
      if (Array.isArray(value)) safe[countKey] = Math.min(value.length, 100000);
    }
  }
  return Object.keys(safe).length > 0 ? sanitizeTraceValue(safe, 0, { source: 'result' }) : undefined;
}
function isCommandToolName(toolName: any) {
  const normalized = (0, reasoning_utils_1.normalizeToolName)(toolName);
  const leaf = normalized.split(/[.:/]/).at(-1) ?? normalized;
  return [
    'exec',
    'exec_command',
    'exec-command',
    'bash',
    'shell',
    'command',
    'run',
    'run_command',
    'run-command',
    'apply_patch',
    'apply-patch',
    'patch',
  ].includes(leaf);
}
function isPatchToolName(toolName: any) {
  const normalized = (0, reasoning_utils_1.normalizeToolName)(toolName);
  const leaf = normalized.split(/[.:/]/).at(-1) ?? normalized;
  return ['apply_patch', 'apply-patch', 'patch'].includes(leaf);
}
function sanitizeTraceValue(value: any, depth: any = 0, context: any = {}): any {
  if (value == null) return undefined;
  if (typeof value === 'string') {
    const limit = resolveStringLimit(context);
    return (0, reasoning_utils_1.truncateText)(sanitizeTraceString(value, context), limit);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 2) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, 8).map((item: any) => sanitizeTraceValue(item, depth + 1, { source: context.source }));
  }
  if (typeof value === 'object') {
    const input = value;
    const output: any = {};
    for (const [key, entryValue] of Object.entries(input).slice(0, 12)) {
      output[key] = isSensitiveKey(key)
        ? '[redacted]'
        : sanitizeTraceValue(entryValue, depth + 1, { source: context.source, key });
    }
    return output;
  }
  return (0, reasoning_utils_1.truncateText)(String(value), 180);
}
function sanitizeTraceString(value: any, _context: any) {
  const redactedUrl = redactUrlParams(value);
  const redactedAuth = redactedUrl.replace(BARE_AUTH_SECRET_RE, '$1 [redacted]');
  const redactedJson = redactedAuth.replace(JSON_SECRET_RE, '$1$2[redacted]$2');
  const redactedColon = redactedJson.replace(COLON_SECRET_RE, '$1[redacted]');
  return (0, reasoning_utils_1.redactInlineSecrets)(redactedColon);
}
function resolveStringLimit(context: any) {
  const key = context.key?.toLowerCase() ?? '';
  if (/(?:^|_)(?:command|script|description|prompt|task)(?:$|_)/.test(key)) {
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
const SENSITIVE_KEY_RE =
  /secret|token|password|authorization|cookie|api[-_]?key|credential|private[-_]?key|access[-_]?key|database[-_]?url|connection[-_]?string|bearer|signing[-_]?key|encryption[-_]?key|session[-_]?id|client[-_]?secret|auth[-_]?token/i;
function isSensitiveKey(key: any) {
  return SENSITIVE_KEY_RE.test(key);
}
function redactUrlParams(url: any) {
  return url.replace(
    /([?&])((?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|app[-_]?secret|token|password|passwd|secret|credential|key))=[^&#\s]*/gi,
    '$1$2=[redacted]',
  );
}
/** @internal — test-only helper to reset module-level state between test cases. */
function _resetForTesting() {
  traceRuns.clear();
  staleRunIdsByTrace.clear();
  nextTraceKey = 1;
}

export {
  startToolUseTraceRun,
  clearToolUseTraceRun,
  hasToolUseTraceRun,
  recordToolUseStart,
  recordToolUseEnd,
  finalizeToolUseTraceRun,
  getToolUseTraceSteps,
  sanitizeTraceValue,
  _resetForTesting,
};
