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
import * as promises_1 from 'node:fs/promises';
import * as agent_runtime_1 from 'openclaw/plugin-sdk/agent-runtime';
import * as reply_runtime_1 from 'openclaw/plugin-sdk/reply-runtime';
import * as api_error_1 from '../core/api-error.js';
import * as lark_logger_1 from '../core/lark-logger.js';
import * as lark_client_1 from '../core/lark-client.js';
import * as shutdown_hooks_1 from '../core/shutdown-hooks.js';
import * as send_1 from '../messaging/outbound/send.js';
import * as feedback_store_1 from '../feedback/store.js';
import * as builder_1 from './builder.js';
import * as card_error_1 from './card-error.js';
import * as cardkit_1 from './cardkit.js';
import * as flush_controller_1 from './flush-controller.js';
import * as image_resolver_1 from './image-resolver.js';
import * as markdown_style_1 from './markdown-style.js';
import * as tool_use_display_1 from './tool-use-display.js';
import * as tool_use_trace_store_1 from './tool-use-trace-store.js';
import * as reply_dispatcher_types_1 from './reply-dispatcher-types.js';
import * as unavailable_guard_1 from './unavailable-guard.js';
const log = (0, lark_logger_1.larkLogger)('card/streaming');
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
const retiredRunIds = new Map();
const retiredToolCallIds = new Map();
function normalizeSessionKey(value: any) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function normalizeCorrelationId(value: any) {
  return typeof value === 'string' ? value.trim() : '';
}
function extractToolCallId(event: any) {
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  return normalizeCorrelationId(data.toolCallId) || normalizeCorrelationId(data.itemId);
}
function pruneCorrelationRegistry() {
  const now = Date.now();
  for (const [runId, expiresAt] of retiredRunIds) {
    if (expiresAt <= now) retiredRunIds.delete(runId);
  }
  for (const [toolCallId, expiresAt] of retiredToolCallIds) {
    if (expiresAt <= now) retiredToolCallIds.delete(toolCallId);
  }
  for (const [runId, pending] of pendingEventsByRunId) {
    if (pending.expiresAt <= now) pendingEventsByRunId.delete(runId);
  }
  if (pendingEventsByRunId.size <= MAX_PENDING_RUNS) return;
  const overflow = pendingEventsByRunId.size - MAX_PENDING_RUNS;
  const oldest = [...pendingEventsByRunId.entries()]
    .sort((left: any, right: any) => left[1].createdAt - right[1].createdAt)
    .slice(0, overflow);
  for (const [runId] of oldest) pendingEventsByRunId.delete(runId);
}
function registerControllerAlias(controller: any, value: any) {
  const alias = normalizeSessionKey(value);
  if (!alias) return;
  controller.sessionAliases.add(alias);
  const active = activeControllersByAlias.get(alias) ?? new Set();
  active.add(controller);
  activeControllersByAlias.set(alias, active);
}
function registerControllerToolCall(controller: any, value: any) {
  const toolCallId = normalizeCorrelationId(value);
  if (!toolCallId || retiredToolCallIds.has(toolCallId)) return false;
  controller.toolCallIds.add(toolCallId);
  const active = controllersByToolCallId.get(toolCallId) ?? new Set();
  active.add(controller);
  controllersByToolCallId.set(toolCallId, active);
  return active.size === 1;
}
function sanitizeBufferedAgentEvent(event: any) {
  const input = event?.data && typeof event.data === 'object' ? event.data : {};
  const data: any = {};
  for (const key of [
    'phase',
    'kind',
    'name',
    'toolCallId',
    'itemId',
    'status',
    'isError',
    'durationMs',
    'exitCode',
    'cwd',
  ]) {
    const value = input[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      data[key] = value;
    }
  }
  if (typeof input.progressText === 'string') {
    data.progressText = input.progressText.slice(0, MAX_PROGRESS_ITEM_CHARS);
  }
  if (input.args !== undefined) {
    data.args = (0, tool_use_trace_store_1.sanitizeTraceValue)(input.args, 0, { source: 'params' });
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
  return {
    runId: normalizeCorrelationId(event?.runId) || undefined,
    sessionKey: normalizeSessionKey(event?.sessionKey) || undefined,
    stream: event?.stream,
    source: event?.source,
    data,
  };
}
function sanitizeTerminalError(value: any) {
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
  if (!text) return 'The agent run failed before producing a final response.';
  return text.length > 800 ? `${text.slice(0, 799)}…` : text;
}
function bufferAgentEvent(event: any) {
  const runId = normalizeCorrelationId(event?.runId);
  if (!runId || retiredRunIds.has(runId)) return;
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
function replayPendingEvents(controller: any, runId: any) {
  const pending = pendingEventsByRunId.get(runId);
  if (!pending) return;
  pendingEventsByRunId.delete(runId);
  for (const event of pending.events) {
    registerControllerAlias(controller, event.sessionKey);
    registerControllerToolCall(controller, extractToolCallId(event));
    controller.enqueueAgentEvent(event);
  }
}
function bindControllerRun(controller: any, value: any, observedSessionKey: any) {
  const runId = normalizeCorrelationId(value);
  if (!runId) return true;
  pruneCorrelationRegistry();
  if (retiredRunIds.has(runId)) return false;
  const owner = controllerByRunId.get(runId);
  if (owner && owner !== controller) return false;
  if (controller.agentRunId && controller.agentRunId !== runId) return false;
  controller.agentRunId = runId;
  controllerByRunId.set(runId, controller);
  registerControllerAlias(controller, observedSessionKey);
  replayPendingEvents(controller, runId);
  return true;
}
function registerActiveController(controller: any) {
  registerControllerAlias(controller, controller.deps.sessionKey);
}
function unregisterActiveController(controller: any) {
  const expiresAt = Date.now() + CORRELATION_PENDING_TTL_MS;
  for (const alias of controller.sessionAliases) {
    const active = activeControllersByAlias.get(alias);
    active?.delete(controller);
    if (active?.size === 0) activeControllersByAlias.delete(alias);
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
    if (active?.size === 0) controllersByToolCallId.delete(toolCallId);
    retiredToolCallIds.set(toolCallId, expiresAt);
  }
  controller.sessionAliases.clear();
  controller.toolCallIds.clear();
  pruneCorrelationRegistry();
}
function resolveUniqueToolCallController(toolCallId: any) {
  if (!toolCallId || retiredToolCallIds.has(toolCallId)) return undefined;
  const active = controllersByToolCallId.get(toolCallId);
  if (!active || active.size !== 1) return undefined;
  return active.values().next().value;
}
function resolveUniqueAliasController(alias: any, runId: any) {
  if (!alias) return undefined;
  const active = activeControllersByAlias.get(alias);
  if (!active) return undefined;
  const candidates = [...active].filter(
    (controller: any) => !controller.agentRunId || !runId || controller.agentRunId === runId,
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}
function routeCorrelatedAgentEvent(input: any) {
  pruneCorrelationRegistry();
  const event = sanitizeBufferedAgentEvent(input);
  const runId = normalizeCorrelationId(event.runId);
  const alias = normalizeSessionKey(event.sessionKey);
  const toolCallId = extractToolCallId(event);
  let controller = runId ? controllerByRunId.get(runId) : undefined;
  controller ??= resolveUniqueToolCallController(toolCallId);
  controller ??= resolveUniqueAliasController(alias, runId);
  if (!controller) {
    if (runId) bufferAgentEvent(event);
    return false;
  }
  if (!bindControllerRun(controller, runId, alias)) {
    if (runId) bufferAgentEvent(event);
    return false;
  }
  registerControllerAlias(controller, alias);
  registerControllerToolCall(controller, toolCallId);
  controller.enqueueAgentEvent(event);
  return true;
}
/** Route sanitized host agent events to exactly one active card. */
function routeAgentEventToActiveController(event: any) {
  return routeCorrelatedAgentEvent({ ...event, source: 'public' });
}
/** Route one awaited agent_end failure to the owning active card. */
async function routeAgentEndToActiveController(input: any) {
  const event: any = {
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
  const alias = normalizeSessionKey(sanitized.sessionKey);
  let controller = runId ? controllerByRunId.get(runId) : undefined;
  controller ??= resolveUniqueAliasController(alias, runId);
  if (!controller) {
    if (runId) bufferAgentEvent(sanitized);
    return false;
  }
  if (!bindControllerRun(controller, runId, alias)) {
    if (runId) bufferAgentEvent(sanitized);
    return false;
  }
  registerControllerAlias(controller, alias);
  await controller.enqueueAgentEvent(sanitized);
  return true;
}
/** Route global before/after tool hooks through the same run owner registry. */
function routeToolHookToActiveController(phase: any, event: any, ctx: any) {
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
function _registerActiveControllerForTesting(controller: any) {
  registerActiveController(controller);
}
function _unregisterActiveControllerForTesting(controller: any) {
  unregisterActiveController(controller);
}
function _bindControllerRunForTesting(controller: any, runId: any, observedSessionKey: any) {
  return bindControllerRun(controller, runId, observedSessionKey);
}
function _resetActiveControllerRegistryForTesting() {
  activeControllersByAlias.clear();
  controllerByRunId.clear();
  controllersByToolCallId.clear();
  pendingEventsByRunId.clear();
  retiredRunIds.clear();
  retiredToolCallIds.clear();
}
// ---------------------------------------------------------------------------
// StreamingCardController
// ---------------------------------------------------------------------------
class StreamingCardController {
  // ---- Explicit state machine ----
  phase: any = 'idle';
  // ---- Structured state ----
  cardKit: any = {
    cardKitCardId: null,
    originalCardKitCardId: null,
    cardKitSequence: 0,
    cardMessageId: null,
  };
  text: any = {
    accumulatedText: '',
    completedText: '',
    streamingPrefix: '',
    lastPartialText: '',
    lastFlushedText: '',
  };
  progress: any = {
    completedText: '',
    itemOrder: [],
    itemsById: new Map(),
    nextLegacyId: 1,
  };
  reasoning: any = {
    accumulatedReasoningText: '',
    reasoningStartTime: null,
    reasoningElapsedMs: 0,
    isReasoningPhase: false,
  };
  toolUse: any = {
    startedAt: null,
    elapsedMs: 0,
    isActive: false,
  };
  // ---- Sub-controllers ----
  flush: any;
  guard: any;
  imageResolver: any;
  // ---- Lifecycle ----
  createEpoch: any = 0;
  _terminalReason: any = null;
  deliverySuppressed: any = false;
  dispatchFullyComplete: any = false;
  cardCreationPromise: any = null;
  disposeShutdownHook: any = null;
  dispatchStartTime: any = Date.now();
  agentRunId: any = null;
  agentSessionId: any = null;
  sessionAliases: any = new Set();
  toolCallIds: any = new Set();
  agentEventChain: any = Promise.resolve();
  toolTraceKey: any = null;
  feedbackDraftQueued: any = false;
  feedbackDraftPersisted: any = false;
  feedbackFinalQueued: any = false;
  // ---- Injected dependencies ----
  deps: any;
  elapsed() {
    return Date.now() - this.dispatchStartTime;
  }
  needsFooterMetrics() {
    const footer = this.deps.resolvedFooter;
    return footer.tokens || footer.cache || footer.context || footer.model || footer.sessionId;
  }
  async getFooterSessionMetrics() {
    try {
      const runtime = lark_client_1.LarkClient.runtime;
      if (!runtime) return undefined;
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
      const defaultAgentId = (0, agent_runtime_1.resolveDefaultAgentId)(this.deps.cfg);
      const fallbackKey = key.replace(/^(agent):[^:]+:/, `$1:${defaultAgentId}:`);
      const candidateKeys = fallbackKey !== key ? [key, fallbackKey] : [key];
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
        const metrics: any = {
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
        this.agentSessionId = metrics.sessionId ?? this.agentSessionId;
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
      const store = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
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
      const metrics: any = {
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
      this.agentSessionId = metrics.sessionId ?? this.agentSessionId;
      log.debug('footer metrics lookup: session entry found', {
        sessionKey: this.deps.sessionKey,
        matchedKey,
        storePath,
        source: 'channel.session.file',
      });
      return metrics;
    } catch (err: any) {
      log.warn('footer metrics lookup failed', { error: String(err), sessionKey: this.deps.sessionKey });
      return undefined;
    }
  }
  constructor(deps: any) {
    this.deps = deps;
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
  shouldSkipForUnavailable(source: any) {
    return this.guard.shouldSkip(source);
  }
  /** Attempt to terminate the pipeline due to an unavailable message error. */
  terminateIfUnavailable(source: any, err: any) {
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
    if (!this.shouldDisplayToolUse) return null;
    const traceSteps = (0, tool_use_trace_store_1.getToolUseTraceSteps)(this.toolTraceKey);
    return (0, tool_use_display_1.normalizeToolUseDisplay)({
      traceSteps,
      showFullPaths: this.deps.toolUseDisplay.showFullPaths,
      showResultDetails: this.deps.toolUseDisplay.showToolResultDetails,
    });
  }
  get visibleToolUseElapsedMs() {
    if (!this.shouldDisplayToolUse || !this.toolUse.startedAt) {
      return undefined;
    }
    return this.toolUse.elapsedMs || Date.now() - this.toolUse.startedAt;
  }
  computeToolUseTitleSuffix(display: any) {
    if (!this.shouldDisplayToolUse) return undefined;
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
    if (!feedback) return null;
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
      promptText: feedback.sourceText,
      eligibleSkills: feedback.eligibleSkills,
      status: 'active',
      startedAtMs: feedback.startedAt,
    };
  }
  buildFeedbackFinalRecord(answerText: any, cardSequence: any, status: any = 'completed') {
    const feedback = this.deps.feedback;
    if (!feedback || !this.cardKit.cardMessageId) return null;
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
    if (this.feedbackDraftQueued) return;
    const record = this.buildFeedbackDraftRecord();
    if (!record) return;
    this.feedbackDraftQueued = true;
    setImmediate(() => {
      if (this.feedbackDraftPersisted) return;
      try {
        (0, feedback_store_1.registerFeedbackTurn)(record);
        this.feedbackDraftPersisted = true;
      } catch (err: any) {
        log.warn('feedback turn draft persistence failed', {
          turnId: record.turnId,
          error: String(err),
        });
      }
    });
  }
  persistFeedbackFinal(answerText: any, cardSequence: any, status: any = 'completed') {
    if (this.feedbackFinalQueued) return true;
    const record = this.buildFeedbackFinalRecord(answerText, cardSequence, status);
    if (!record) return false;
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
    } catch (err: any) {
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
  shouldProceed(source: any) {
    if (this.deliverySuppressed || this.guard.isTerminated || this.guard.shouldSkip(source)) return false;
    return !this.isTerminalPhase;
  }
  // ------------------------------------------------------------------
  // State machine
  // ------------------------------------------------------------------
  isStaleCreate(epoch: any) {
    return epoch !== this.createEpoch;
  }
  transition(to: any, source: any, reason: any = null) {
    const from = this.phase;
    if (from === to) return false;
    if (!reply_dispatcher_types_1.PHASE_TRANSITIONS[from as reply_dispatcher_types_1.CardPhase].has(to)) {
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
    unregisterActiveController(this);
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
  bindCorrelation(runId: any, toolCallId: any, observedSessionKey: any) {
    if (!bindControllerRun(this, runId, observedSessionKey)) return false;
    registerControllerToolCall(this, toolCallId);
    return true;
  }
  enqueueAgentEvent(event: any) {
    this.agentEventChain = this.agentEventChain
      .then(() => this.onAgentEvent(event))
      .catch((err: any) => {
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
    if (!this.toolUse.startedAt) return;
    this.toolUse.elapsedMs = Date.now() - this.toolUse.startedAt;
    this.toolUse.isActive = false;
  }
  rebuildProgressText() {
    while (this.progress.itemOrder.length > MAX_PROGRESS_ITEMS) {
      const removed = this.progress.itemOrder.shift();
      if (removed) this.progress.itemsById.delete(removed);
    }
    let entries = this.progress.itemOrder
      .map((itemId: any) => this.progress.itemsById.get(itemId))
      .filter((entry: any) => Boolean(entry));
    while (entries.length > 1 && entries.join(PROGRESS_SEPARATOR).length > MAX_PROGRESS_TOTAL_CHARS) {
      const removed = this.progress.itemOrder.shift();
      if (removed) this.progress.itemsById.delete(removed);
      entries = this.progress.itemOrder
        .map((itemId: any) => this.progress.itemsById.get(itemId))
        .filter((entry: any) => Boolean(entry));
    }
    this.progress.completedText = entries.join(PROGRESS_SEPARATOR).slice(0, MAX_PROGRESS_TOTAL_CHARS);
  }
  captureProgressText(value: any, itemId: any = undefined) {
    const rawText = value?.trim();
    if (!rawText || this.deps.progressDisplay === 'off') return false;
    const text =
      rawText.length > MAX_PROGRESS_ITEM_CHARS ? `${rawText.slice(0, MAX_PROGRESS_ITEM_CHARS - 1)}…` : rawText;
    let key = itemId?.trim();
    if (!key) {
      for (const existing of this.progress.itemsById.values()) {
        if (existing === text) return false;
      }
      key = `legacy:${this.progress.nextLegacyId}`;
      this.progress.nextLegacyId += 1;
    }
    if (this.progress.itemsById.get(key) === text) return false;
    if (!this.progress.itemsById.has(key)) {
      this.progress.itemOrder.push(key);
    }
    this.progress.itemsById.set(key, text);
    this.rebuildProgressText();
    return true;
  }
  get terminalProgressText() {
    return this.deps.progressDisplay === 'live-and-collapsed' ? this.progress.completedText || undefined : undefined;
  }
  finalizePendingToolUse(source: any) {
    const finalized = (0, tool_use_trace_store_1.finalizeToolUseTraceRun)(this.toolTraceKey);
    if (finalized > 0) {
      log.warn('finalized tool calls without a correlated terminal event', {
        sessionKey: this.deps.sessionKey,
        source,
        count: finalized,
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
  async onDeliver(payload: any, kind: any) {
    if (!this.shouldProceed('onDeliver')) return;
    const text = payload.text ?? '';
    if (!text.trim()) return;
    await this.ensureCardCreated();
    if (!this.shouldProceed('onDeliver.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    this.captureToolUseElapsed();
    const split = (0, builder_1.splitReasoningText)(text);
    if (split.reasoningText && !split.answerText) {
      // Pure reasoning payload
      this.reasoning.reasoningElapsedMs = this.reasoning.reasoningStartTime
        ? Date.now() - this.reasoning.reasoningStartTime
        : 0;
      this.reasoning.accumulatedReasoningText = split.reasoningText;
      this.reasoning.isReasoningPhase = true;
      await this.throttledCardUpdate();
      return;
    }
    // Answer payload (may also contain inline reasoning from tags)
    this.reasoning.isReasoningPhase = false;
    if (split.reasoningText) {
      this.reasoning.accumulatedReasoningText = split.reasoningText;
    }
    const answerText = split.answerText ?? text;
    if (kind === 'block') {
      this.captureProgressText(answerText);
      if (this.deps.progressDisplay === 'off') return;
      // Partial streaming normally already owns the live text. For a
      // non-streamed block, append it once so progress remains visible.
      if (!this.text.lastPartialText && !this.text.accumulatedText.includes(answerText)) {
        this.text.accumulatedText += (this.text.accumulatedText ? '\n\n' : '') + answerText;
        this.text.streamingPrefix = this.text.accumulatedText;
        await this.throttledCardUpdate();
      }
      return;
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
  async onReasoningStream(payload: any) {
    if (!this.shouldProceed('onReasoningStream')) return;
    await this.ensureCardCreated();
    if (!this.shouldProceed('onReasoningStream.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    const rawText = payload.text ?? '';
    if (!rawText) return;
    if (!this.reasoning.reasoningStartTime) {
      this.reasoning.reasoningStartTime = Date.now();
    }
    this.reasoning.isReasoningPhase = true;
    const split = (0, builder_1.splitReasoningText)(rawText);
    this.reasoning.accumulatedReasoningText = split.reasoningText ?? rawText;
    await this.throttledCardUpdate();
  }
  async onProgressItem(payload: any) {
    if (!this.shouldProceed('onProgressItem')) return;
    if (!this.bindCorrelation(payload.runId, undefined, payload.sessionKey)) return;
    if (payload.kind && payload.kind !== 'preamble') return;
    if (!this.captureProgressText(payload.progressText, payload.itemId)) return;
    await this.ensureCardCreated();
    if (!this.shouldProceed('onProgressItem.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    await this.throttledCardUpdate();
  }
  async onAgentEvent(event: any) {
    if (!this.shouldProceed('onAgentEvent')) return;
    const data = event?.data && typeof event.data === 'object' ? event.data : {};
    const eventToolCallId = extractToolCallId(event);
    if (!this.bindCorrelation(event?.runId, eventToolCallId, event?.sessionKey)) return;
    if (event?.stream === 'error') {
      const detail =
        typeof data.error === 'string' ? data.error : 'The agent run failed before producing a final response.';
      await this.onError(new Error(detail), { kind: 'final' });
      return;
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
        });
      }
      return;
    }
    if (event?.stream !== 'tool' || !this.shouldDisplayToolUse) return;
    const phase = typeof data.phase === 'string' ? data.phase : '';
    const toolName = typeof data.name === 'string' ? data.name : 'tool';
    const toolCallId = eventToolCallId || undefined;
    const source = event?.source === 'hook' ? 'hook' : 'public';
    if (phase === 'start') {
      (0, tool_use_trace_store_1.recordToolUseStart)({
        traceKey: this.toolTraceKey,
        toolName,
        toolParams: data.args,
        toolCallId,
        runId: event.runId,
        source,
      });
    } else if (phase === 'result') {
      const status = typeof data.status === 'string' ? data.status.toLowerCase() : undefined;
      const failed =
        data.isError === true || (status != null && !['success', 'succeeded', 'completed', 'done'].includes(status));
      (0, tool_use_trace_store_1.recordToolUseEnd)({
        traceKey: this.toolTraceKey,
        toolName,
        toolCallId,
        runId: event.runId,
        result: data.result ?? {
          status,
          meta: data.meta,
        },
        error: failed ? (typeof data.error === 'string' ? data.error : `tool ${status ?? 'failed'}`) : undefined,
        durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
        source,
      });
    } else {
      return;
    }
    this.markToolUseActivity();
    await this.ensureCardCreated();
    if (!this.shouldProceed('onAgentEvent.tool.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    if (this.cardKit.cardKitCardId) {
      await this.throttledToolUseStatusUpdate();
      return;
    }
    await this.throttledCardUpdate();
  }
  async onToolStart(payload: any) {
    if (!this.shouldProceed('onToolStart')) return;
    if (!this.shouldDisplayToolUse) return;
    if (payload.phase && payload.phase !== 'start') return;
    const toolCallId = payload.toolCallId ?? payload.itemId;
    if (!this.bindCorrelation(payload.runId, toolCallId, payload.sessionKey)) return;
    (0, tool_use_trace_store_1.recordToolUseStart)({
      traceKey: this.toolTraceKey,
      toolName: payload.name ?? 'tool',
      toolParams: payload.args,
      toolCallId,
      runId: payload.runId,
      source: 'direct',
    });
    this.markToolUseActivity();
    await this.ensureCardCreated();
    if (!this.shouldProceed('onToolStart.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    if (this.cardKit.cardKitCardId) {
      await this.throttledToolUseStatusUpdate();
      return;
    }
    await this.throttledCardUpdate();
  }
  async onCommandOutput(payload: any) {
    if (!this.shouldProceed('onCommandOutput')) return;
    if (!this.shouldDisplayToolUse) return;
    const toolCallId = payload.toolCallId ?? payload.itemId;
    if (!this.bindCorrelation(payload.runId, toolCallId, payload.sessionKey)) return;
    const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : undefined;
    const terminalStatuses = new Set([
      'completed',
      'succeeded',
      'success',
      'done',
      'failed',
      'error',
      'declined',
      'cancelled',
      'canceled',
      'timed_out',
      'timeout',
      'blocked',
      'aborted',
      'unknown',
    ]);
    const terminal =
      ['end', 'result', 'completed'].includes(payload.phase) ||
      (status != null && terminalStatuses.has(status)) ||
      typeof payload.exitCode === 'number';
    if (terminal) {
      const failedStatuses = new Set([
        'failed',
        'error',
        'declined',
        'cancelled',
        'canceled',
        'timed_out',
        'timeout',
        'blocked',
        'aborted',
        'unknown',
      ]);
      const failedByStatus = status != null && failedStatuses.has(status);
      const failedByExit = typeof payload.exitCode === 'number' && payload.exitCode !== 0;
      const failureLabel = failedByStatus ? status : failedByExit ? `exit ${payload.exitCode}` : undefined;
      (0, tool_use_trace_store_1.recordToolUseEnd)({
        traceKey: this.toolTraceKey,
        toolName: payload.name ?? 'bash',
        toolCallId,
        runId: payload.runId,
        result: {
          status,
          exitCode: payload.exitCode,
          durationMs: payload.durationMs,
          cwd: payload.cwd,
        },
        error: failureLabel ? `command ${failureLabel}` : undefined,
        durationMs: payload.durationMs,
        source: 'direct',
      });
    }
    // Raw command output is intentionally not copied into the card trace.
    await this.onToolPayload({});
  }
  async onPatchSummary(payload: any) {
    if (!this.shouldProceed('onPatchSummary')) return;
    if (!this.shouldDisplayToolUse) return;
    const toolCallId = payload.toolCallId ?? payload.itemId;
    if (!this.bindCorrelation(payload.runId, toolCallId, payload.sessionKey)) return;
    const terminal = payload.phase == null || ['end', 'result', 'completed'].includes(payload.phase);
    if (terminal) {
      (0, tool_use_trace_store_1.recordToolUseEnd)({
        traceKey: this.toolTraceKey,
        toolName: payload.name ?? 'apply_patch',
        toolCallId,
        runId: payload.runId,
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
  async onToolPayload(_payload: any) {
    if (!this.shouldProceed('onToolPayload')) return;
    if (!this.shouldDisplayToolUse) return;
    this.markToolUseActivity();
    await this.ensureCardCreated();
    if (!this.shouldProceed('onToolPayload.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    if (this.cardKit.cardKitCardId) {
      await this.throttledToolUseStatusUpdate();
      return;
    }
    await this.throttledCardUpdate();
  }
  async onPartialReply(payload: any) {
    if (!this.shouldProceed('onPartialReply')) return;
    // Use splitReasoningText (consistent with onDeliver/onReasoningStream)
    // to extract <think> tag content before stripping it from the answer.
    // Reasoning bodies are deliberately discarded because upstream does
    // not classify them as publishable summaries versus raw reasoning.
    const rawText = payload.text ?? '';
    const split = (0, builder_1.splitReasoningText)(rawText);
    const text = split.answerText ?? (0, builder_1.stripReasoningTags)(rawText);
    log.debug('onPartialReply', { len: text.length });
    if (!text) return;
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
    // 检测回复边界：文本长度缩短 → 新回复开始
    if (this.text.lastPartialText && text.length < this.text.lastPartialText.length) {
      this.captureProgressText(this.text.lastPartialText);
      if (this.deps.progressDisplay !== 'off') {
        this.text.streamingPrefix += (this.text.streamingPrefix ? '\n\n' : '') + this.text.lastPartialText;
      }
    }
    this.text.lastPartialText = text;
    this.text.accumulatedText = this.text.streamingPrefix ? this.text.streamingPrefix + '\n\n' + text : text;
    // NO_REPLY 缓冲
    if (!this.text.streamingPrefix && reply_runtime_1.SILENT_REPLY_TOKEN.startsWith(this.text.accumulatedText.trim())) {
      log.debug('onPartialReply: buffering NO_REPLY prefix');
      return;
    }
    await this.ensureCardCreated();
    if (!this.shouldProceed('onPartialReply.postCreate')) return;
    if (!this.cardKit.cardMessageId) return;
    if (this.deps.progressDisplay === 'off') return;
    await this.throttledCardUpdate();
  }
  async onError(err: any, info: any) {
    if (this.guard.terminate('onError', err)) return;
    log.error(`${info.kind} reply failed`, { error: String(err) });
    this.captureToolUseElapsed();
    this.finalizePendingToolUse('onError');
    this.finalizeCard('onError', 'error');
    await this.flush.waitForFlush();
    if (this.cardCreationPromise) await this.cardCreationPromise;
    const errorEffectiveCardId = this.cardKit.cardKitCardId ?? this.cardKit.originalCardKitCardId;
    const footerMetrics = this.needsFooterMetrics() ? await this.getFooterSessionMetrics() : undefined;
    const toolUseDisplay = this.computeToolUseDisplay();
    const errorDetail = sanitizeTerminalError(err);
    try {
      if (this.cardKit.cardMessageId) {
        const rawErrorText = this.text.accumulatedText
          ? `${this.text.accumulatedText}\n\n---\n**Error**: ${errorDetail}`
          : `**Error**: ${errorDetail}`;
        this.persistFeedbackFinal(rawErrorText, errorEffectiveCardId ? this.cardKit.cardKitSequence + 1 : 0, 'failed');
        const terminalContent = prepareTerminalCardContent(
          {
            text: rawErrorText,
            reasoningText: this.reasoning.accumulatedReasoningText || undefined,
          },
          this.imageResolver,
        );
        const errorCard = (0, builder_1.buildCardContent)('complete', {
          text: terminalContent.text,
          progressText: this.terminalProgressText,
          reasoningText: terminalContent.reasoningText,
          reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
          toolUseSteps: toolUseDisplay?.steps,
          toolUseTitleSuffix: this.computeToolUseTitleSuffix(toolUseDisplay),
          toolUseElapsedMs: this.visibleToolUseElapsedMs,
          showToolUse: this.deps.toolUseDisplay.showToolUse,
          elapsedMs: this.elapsed(),
          isError: true,
          footer: this.deps.resolvedFooter,
          footerMetrics,
        });
        if (errorEffectiveCardId) {
          await this.closeStreamingAndUpdate(errorEffectiveCardId, errorCard, 'onError');
        } else {
          await (0, send_1.updateCardFeishu)({
            cfg: this.deps.cfg,
            messageId: this.cardKit.cardMessageId,
            card: errorCard,
            accountId: this.deps.accountId,
          });
        }
      }
    } catch {
      // Ignore update failures during error handling
    } finally {
      (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
    }
  }
  async onIdle() {
    if (this.guard.isTerminated || this.guard.shouldSkip('onIdle')) return;
    if (!this.dispatchFullyComplete) return;
    if (this.isTerminalPhase) return;
    this.captureToolUseElapsed();
    this.finalizePendingToolUse('onIdle');
    this.finalizeCard('onIdle', 'normal');
    await this.flush.waitForFlush();
    if (this.cardCreationPromise) {
      await this.cardCreationPromise;
      await new Promise((resolve: any) => setTimeout(resolve, 0));
      await this.flush.waitForFlush();
    }
    const idleEffectiveCardId = this.cardKit.cardKitCardId ?? this.cardKit.originalCardKitCardId;
    try {
      if (this.cardKit.cardMessageId) {
        if (idleEffectiveCardId) {
          const seqBeforeClose = this.cardKit.cardKitSequence;
          this.cardKit.cardKitSequence += 1;
          log.info('onIdle: closing streaming mode', {
            seqBefore: seqBeforeClose,
            seqAfter: this.cardKit.cardKitSequence,
          });
          await (0, cardkit_1.setCardStreamingMode)({
            cfg: this.deps.cfg,
            cardId: idleEffectiveCardId,
            streamingMode: false,
            sequence: this.cardKit.cardKitSequence,
            accountId: this.deps.accountId,
          });
        }
        const isNoReplyLeak =
          !this.text.completedText && reply_runtime_1.SILENT_REPLY_TOKEN.startsWith(this.text.accumulatedText.trim());
        const visibleReplyText = this.text.completedText || (isNoReplyLeak ? '' : this.text.accumulatedText);
        const hasVisibleReply = Boolean(visibleReplyText.trim());
        const displayText = visibleReplyText || reply_dispatcher_types_1.EMPTY_REPLY_FALLBACK_TEXT;
        if (!this.text.completedText && !this.text.accumulatedText) {
          log.warn('reply completed without visible text, using empty-reply fallback');
        }
        // 等待图片异步解析（最多 15s），避免终态卡片留占位符
        const resolvedDisplayText = await this.imageResolver.resolveImagesAwait(displayText, 15_000);
        const idleToolUseDisplay = this.computeToolUseDisplay();
        const terminalContent = prepareTerminalCardContent(
          {
            text: resolvedDisplayText,
            reasoningText: this.reasoning.accumulatedReasoningText || undefined,
          },
          this.imageResolver,
        );
        const footerMetrics = this.needsFooterMetrics() ? await this.getFooterSessionMetrics() : undefined;
        const feedbackPersisted =
          !this.deps.feedback ||
          this.persistFeedbackFinal(
            resolvedDisplayText,
            idleEffectiveCardId ? this.cardKit.cardKitSequence + 1 : 0,
            hasVisibleReply ? 'completed' : 'no_reply',
          );
        const feedbackReady = hasVisibleReply && feedbackPersisted;
        const completeCardData: any = {
          text: terminalContent.text,
          progressText: this.terminalProgressText,
          reasoningText: terminalContent.reasoningText,
          reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
          toolUseSteps: idleToolUseDisplay?.steps,
          toolUseTitleSuffix: this.computeToolUseTitleSuffix(idleToolUseDisplay),
          toolUseElapsedMs: this.visibleToolUseElapsedMs,
          showToolUse: this.deps.toolUseDisplay.showToolUse,
          elapsedMs: this.elapsed(),
          isError: !hasVisibleReply,
          footer: this.deps.resolvedFooter,
          footerMetrics,
          feedback: this.deps.feedback && feedbackReady ? { turnId: this.deps.feedback.turnId } : undefined,
        };
        const updateFinalCard = async (card: any, source: any) => {
          if (idleEffectiveCardId) {
            const seqBeforeUpdate = this.cardKit.cardKitSequence;
            this.cardKit.cardKitSequence += 1;
            log.info('onIdle: updating final card', {
              source,
              seqBefore: seqBeforeUpdate,
              seqAfter: this.cardKit.cardKitSequence,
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
        };
        const completeCard = (0, builder_1.buildCardContent)('complete', completeCardData);
        try {
          await updateFinalCard(completeCard, 'complete');
        } catch (feedbackError: any) {
          if (!completeCardData.feedback) throw feedbackError;
          // Feedback is an enhancement, never a completion dependency.
          // If Feishu rejects a feedback element, retry the exact final
          // answer without the feedback section so progress still
          // collapses and the runtime footer becomes visible.
          log.warn('final card update with feedback failed; retrying without feedback', {
            error: String(feedbackError),
          });
          const fallbackCard = (0, builder_1.buildCardContent)('complete', {
            ...completeCardData,
            feedback: undefined,
          });
          await updateFinalCard(fallbackCard, 'feedback_fallback');
        }
        log.info('reply completed, card finalized', {
          elapsedMs: this.elapsed(),
          isCardKit: !!idleEffectiveCardId,
        });
      }
    } catch (err: any) {
      log.warn('final card update failed', { error: String(err) });
    } finally {
      (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
    }
  }
  // ------------------------------------------------------------------
  // External control
  // ------------------------------------------------------------------
  markFullyComplete() {
    log.debug('markFullyComplete', {
      completedTextLen: this.text.completedText.length,
      accumulatedTextLen: this.text.accumulatedText.length,
    });
    this.dispatchFullyComplete = true;
  }
  suppressDelivery(reason: any = 'source_message_recalled') {
    if (this.deliverySuppressed) return;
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
  async abortCard() {
    if (this.deliverySuppressed) return;
    try {
      this.captureToolUseElapsed();
      this.finalizePendingToolUse('abortCard');
      if (!this.transition('aborted', 'abortCard', 'abort')) return;
      // transition() already executed onEnterTerminalPhase (cancel + complete + dispose hook)
      // Only need to wait for any in-flight flush to finish
      await this.flush.waitForFlush();
      if (this.cardCreationPromise) await this.cardCreationPromise;
      const effectiveCardId = this.cardKit.cardKitCardId ?? this.cardKit.originalCardKitCardId;
      const elapsedMs = Date.now() - this.dispatchStartTime;
      const abortToolUseDisplay = this.computeToolUseDisplay();
      const terminalContent = prepareTerminalCardContent(
        {
          text: this.text.accumulatedText || 'Aborted.',
          reasoningText: this.reasoning.accumulatedReasoningText || undefined,
        },
        this.imageResolver,
      );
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
          showToolUse: this.deps.toolUseDisplay.showToolUse,
          elapsedMs,
          isAborted: true,
          footer: this.deps.resolvedFooter,
          footerMetrics,
        });
        await this.closeStreamingAndUpdate(effectiveCardId, abortCardContent, 'abortCard');
        log.info('abortCard completed', { effectiveCardId });
      } else if (this.cardKit.cardMessageId) {
        // IM fallback: 卡片不是通过 CardKit 发的，用 im.message.patch 更新
        const abortCard = (0, builder_1.buildCardContent)('complete', {
          text: terminalContent.text,
          progressText: this.terminalProgressText,
          reasoningText: terminalContent.reasoningText,
          reasoningElapsedMs: this.reasoning.reasoningElapsedMs || undefined,
          toolUseSteps: abortToolUseDisplay?.steps,
          toolUseTitleSuffix: this.computeToolUseTitleSuffix(abortToolUseDisplay),
          toolUseElapsedMs: this.visibleToolUseElapsedMs,
          showToolUse: this.deps.toolUseDisplay.showToolUse,
          elapsedMs,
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
        });
      }
    } catch (err: any) {
      log.warn('abortCard failed', { error: String(err) });
    } finally {
      (0, tool_use_trace_store_1.clearToolUseTraceRun)(this.toolTraceKey);
    }
  }
  // ------------------------------------------------------------------
  // Internal: card creation
  // ------------------------------------------------------------------
  async ensureCardCreated() {
    if (this.guard.shouldSkip('ensureCardCreated.precheck')) return;
    if (this.cardKit.cardMessageId || this.phase === 'creation_failed' || this.isTerminalPhase) {
      return;
    }
    if (this.cardCreationPromise) {
      await this.cardCreationPromise;
      return;
    }
    if (!this.transition('creating', 'ensureCardCreated')) return;
    this.createEpoch += 1;
    const epoch = this.createEpoch;
    this.cardCreationPromise = (async () => {
      try {
        try {
          // Step 1: Create card entity
          const cId = await (0, cardkit_1.createCardEntity)({
            cfg: this.deps.cfg,
            card: (0, builder_1.buildStreamingThinkingCard)(this.deps.toolUseDisplay.showToolUse),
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
            this.disposeShutdownHook = (0, shutdown_hooks_1.registerShutdownHook)(`streaming-card:${cId}`, () =>
              this.abortCard(),
            );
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
          } else {
            throw new Error('card.create returned empty card_id');
          }
        } catch (cardKitErr: any) {
          if (this.isStaleCreate(epoch)) return;
          if (this.guard.terminate('ensureCardCreated.cardkitFlow', cardKitErr)) {
            return;
          }
          // CardKit flow failed — fall back to regular IM card
          const apiDetail = extractApiDetail(cardKitErr);
          log.warn('CardKit flow failed, falling back to IM', { apiDetail });
          this.cardKit.cardKitCardId = null;
          this.cardKit.originalCardKitCardId = null;
          const fallbackCard = (0, builder_1.buildCardContent)('streaming', {
            showToolUse: this.deps.toolUseDisplay.showToolUse,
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
      } catch (err: any) {
        if (this.isStaleCreate(epoch)) return;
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
    if (this.deliverySuppressed || !this.cardKit.cardMessageId || this.isTerminalPhase) return;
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
      const displayText = this.buildDisplayText();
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
            streamingText: optimizedText,
          });
          const prevSeq = this.cardKit.cardKitSequence;
          this.cardKit.cardKitSequence += 1;
          log.debug('flushCardUpdate: tool panel seq bump', {
            seqBefore: prevSeq,
            seqAfter: this.cardKit.cardKitSequence,
            toolUseRevision,
          });
          await (0, cardkit_1.updateCardKitCard)({
            cfg: this.deps.cfg,
            cardId: this.cardKit.cardKitCardId,
            card,
            sequence: this.cardKit.cardKitSequence,
            accountId: this.deps.accountId,
          });
          this.text.lastFlushedText = resolvedText;
          this.lastFlushedToolUsePanelRevision = toolUseRevision;
          this.lastToolUseStatusUpdateTime = Date.now();
          this.cancelPendingToolUseStatusUpdate();
          if (this.toolUsePanelRevision > toolUseRevision) {
            this.schedulePendingToolUseStatusUpdate(reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS);
          }
        } else if (resolvedText !== this.text.lastFlushedText) {
          const prevSeq = this.cardKit.cardKitSequence;
          this.cardKit.cardKitSequence += 1;
          log.debug('flushCardUpdate: answer seq bump', {
            seqBefore: prevSeq,
            seqAfter: this.cardKit.cardKitSequence,
          });
          await (0, cardkit_1.streamCardContent)({
            cfg: this.deps.cfg,
            cardId: this.cardKit.cardKitCardId,
            elementId: builder_1.STREAMING_ELEMENT_ID,
            content: optimizedText,
            sequence: this.cardKit.cardKitSequence,
            accountId: this.deps.accountId,
          });
          this.text.lastFlushedText = resolvedText;
        }
      } else {
        log.debug('flushCardUpdate: IM patch fallback');
        const flushDisplay = this.computeToolUseDisplay();
        const card = (0, builder_1.buildCardContent)('streaming', {
          text: this.reasoning.isReasoningPhase ? '' : resolvedText,
          reasoningText: this.reasoning.isReasoningPhase ? this.reasoning.accumulatedReasoningText : undefined,
          toolUseSteps: flushDisplay?.steps,
          toolUseTitleSuffix: this.computeToolUseTitleSuffix(flushDisplay),
          showToolUse: this.deps.toolUseDisplay.showToolUse,
        });
        await (0, send_1.updateCardFeishu)({
          cfg: this.deps.cfg,
          messageId: this.cardKit.cardMessageId,
          card: card,
          accountId: this.deps.accountId,
        });
      }
    } catch (err: any) {
      if (this.guard.terminate('flushCardUpdate', err)) return;
      const apiCode = (0, api_error_1.extractLarkApiCode)(err);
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
      }
    }
  }
  buildDisplayText() {
    const progressDisplay =
      this.deps.progressDisplay !== 'off' && this.progress.completedText
        ? `🧭 **实时排查进度**\n\n${this.progress.completedText}`
        : '';
    let answerDisplay = this.text.accumulatedText;
    if (this.reasoning.isReasoningPhase && this.reasoning.accumulatedReasoningText) {
      const reasoningDisplay = `💭 **Thinking...**\n\n${this.reasoning.accumulatedReasoningText}`;
      answerDisplay = answerDisplay ? answerDisplay + '\n\n' + reasoningDisplay : reasoningDisplay;
    }
    if (!progressDisplay) return answerDisplay;
    return answerDisplay ? `${progressDisplay}\n\n---\n\n${answerDisplay}` : progressDisplay;
  }
  async throttledCardUpdate() {
    if (this.guard.shouldSkip('throttledCardUpdate')) return;
    const throttleMs = this.cardKit.cardKitCardId
      ? reply_dispatcher_types_1.THROTTLE_CONSTANTS.CARDKIT_MS
      : reply_dispatcher_types_1.THROTTLE_CONSTANTS.PATCH_MS;
    await this.flush.throttledUpdate(throttleMs);
  }
  // ---- Tool-use status streaming (pre-answer phase) ----
  lastToolUseStatusUpdateTime: any = 0;
  pendingToolUseStatusTimer: any = null;
  toolUsePanelRevision: any = 0;
  lastFlushedToolUsePanelRevision: any = 0;
  cancelPendingToolUseStatusUpdate() {
    if (!this.pendingToolUseStatusTimer) return;
    clearTimeout(this.pendingToolUseStatusTimer);
    this.pendingToolUseStatusTimer = null;
  }
  schedulePendingToolUseStatusUpdate(delayMs: any) {
    if (this.pendingToolUseStatusTimer || this.isTerminalPhase) return;
    this.pendingToolUseStatusTimer = setTimeout(
      () => {
        this.pendingToolUseStatusTimer = null;
        void this.flush.flush();
      },
      Math.max(0, delayMs),
    );
  }
  async throttledToolUseStatusUpdate() {
    if (!this.cardKit.cardKitCardId) return;
    this.toolUsePanelRevision += 1;
    const now = Date.now();
    const elapsed = now - this.lastToolUseStatusUpdateTime;
    if (elapsed < reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS) {
      this.schedulePendingToolUseStatusUpdate(
        reply_dispatcher_types_1.THROTTLE_CONSTANTS.REASONING_STATUS_MS - elapsed,
      );
      return;
    }
    this.cancelPendingToolUseStatusUpdate();
    await this.flush.flush();
  }
  // ------------------------------------------------------------------
  // Internal: lifecycle helpers
  // ------------------------------------------------------------------
  finalizeCard(source: any, reason: any) {
    this.transition('completed', source, reason);
  }
  /**
   * Close streaming mode then update card content (shared by onError and abortCard).
   */
  async closeStreamingAndUpdate(cardId: any, card: any, label: any) {
    const seqBeforeClose = this.cardKit.cardKitSequence;
    this.cardKit.cardKitSequence += 1;
    log.info(`${label}: closing streaming mode`, {
      seqBefore: seqBeforeClose,
      seqAfter: this.cardKit.cardKitSequence,
    });
    await (0, cardkit_1.setCardStreamingMode)({
      cfg: this.deps.cfg,
      cardId,
      streamingMode: false,
      sequence: this.cardKit.cardKitSequence,
      accountId: this.deps.accountId,
    });
    const seqBeforeUpdate = this.cardKit.cardKitSequence;
    this.cardKit.cardKitSequence += 1;
    log.info(`${label}: updating card`, {
      seqBefore: seqBeforeUpdate,
      seqAfter: this.cardKit.cardKitSequence,
    });
    await (0, cardkit_1.updateCardKitCard)({
      cfg: this.deps.cfg,
      cardId,
      card: (0, builder_1.toCardKit2)(card),
      sequence: this.cardKit.cardKitSequence,
      accountId: this.deps.accountId,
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
function prepareTerminalCardContent(
  content: any,
  imageResolver: any,
  tableLimit: any = card_error_1.FEISHU_CARD_TABLE_LIMIT,
) {
  const resolvedReasoningText = content.reasoningText ? imageResolver.resolveImages(content.reasoningText) : undefined;
  const resolvedText = imageResolver.resolveImages(content.text);
  const sanitizedSegments = (0, card_error_1.sanitizeTextSegmentsForCard)(
    resolvedReasoningText ? [resolvedReasoningText, resolvedText] : [resolvedText],
    tableLimit,
  );
  if (resolvedReasoningText) {
    return {
      reasoningText: sanitizedSegments[0],
      text: sanitizedSegments[1],
    };
  }
  return { text: sanitizedSegments[0] };
}
function extractApiDetail(err: any) {
  if (!err || typeof err !== 'object') return String(err);
  const e = err;
  return e.response?.data ? JSON.stringify(e.response.data) : String(err);
}

export {
  routeAgentEventToActiveController,
  routeAgentEndToActiveController,
  routeToolHookToActiveController,
  _registerActiveControllerForTesting,
  _unregisterActiveControllerForTesting,
  _bindControllerRunForTesting,
  _resetActiveControllerRegistryForTesting,
  prepareTerminalCardContent,
  StreamingCardController,
};
