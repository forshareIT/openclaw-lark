// SPDX-License-Identifier: MIT

/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Mode A: Single live-updating CardKit v2 tracker card for background
 * OpenClaw session-event continuations (`Exec completed`, `subagent announce`,
 * queued followups, etc.).
 *
 * Instead of posting fragmented plain-text bubbles for each async callback,
 * this module maintains one persistent CardKit card per background task chain
 * (scoped by sessionKey / (accountId, chatId, threadId)), updates it in place
 * across stages, collapses earlier stage history, displays clear running vs
 * completed vs attention status, and preserves the exact OpenClaw session ID.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ClawdbotConfig } from '../core/sdk-compat';
import { readSessionEntryAsync, tryResolveDefaultAgentId } from '../core/sdk-compat';
import { getLarkAccount } from '../core/accounts';
import { resolveFooterConfig } from '../core/footer-config';
import { LarkClient } from '../core/lark-client';
import { larkLogger } from '../core/lark-logger';
import type { FeishuFooterConfig } from '../core/types';
import {
  isValidFeishuMessageId,
  parseFeishuSessionScope,
  stripFeishuTargetPrefix,
} from '../core/feishu-message-id';
import type { FeishuSendResult } from '../messaging/types';
import { sendCardByCardIdLark } from '../messaging/outbound/deliver';
import { formatFooterRuntimeSegments } from './builder';
import { createCardEntity, updateCardKitCard } from './cardkit';
import { sanitizeTextSegmentsForCard } from './card-error';
import { buildMarkdownAndChartElements, stripVChartFencesForSummary } from './chart-elements';
import { optimizeMarkdownStyle } from './markdown-style';
import { withFooterModelDisplay } from './model-display';
import { redactInlineSecrets, truncateText } from './reasoning-utils';
import { buildFeedbackElements } from '../feedback/card';
import {
  finalizeFeedbackTurn,
  getFeedbackStore,
  registerFeedbackTurn,
  resolveFeedbackConfig,
  type ResolvedFeedbackConfig,
} from '../feedback/store';

const log = larkLogger('card/background-task');

const TRACKER_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_TRACKER_ENTRIES = 128;
const MAX_STAGES_PER_CARD = 20;
const MAX_HISTORY_STAGE_CHARS = 1200;
const SESSION_IDENTITY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_SESSION_IDENTITIES = 512;
const RUN_CONTINUATION_TTL_MS = 15 * 60 * 1000; // 15 minutes
const IDLE_FINALIZE_DELAY_MS = 3000;

export type BackgroundTaskCardStatus = 'running' | 'completed' | 'attention';

export interface BackgroundTaskStageEntry {
  text: string;
  recordedAt: number;
}

export interface BackgroundTaskCardRecord {
  sessionKey: string;
  accountId: string;
  chatId: string;
  cardChatId?: string;
  threadId?: string;
  replyToMessageId?: string;
  replyInThread: boolean;
  cardId: string;
  cardMessageId?: string;
  sequence: number;
  sessionId?: string;
  status: BackgroundTaskCardStatus;
  lastRunId?: string;
  createdAt: number;
  updatedAt: number;
  entries: BackgroundTaskStageEntry[];
}

export interface BackgroundTaskCardFeedbackOptions {
  turnId: string;
  selected?: unknown;
  portal?: { enabled?: boolean; [key: string]: unknown };
}

export interface BackgroundRunFooterMetrics {
  sessionId?: string;
  model?: string;
  modelDisplay?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  promptTokens?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  contextTokens?: number;
  usageScope?: string;
}

interface BackgroundRunMetricsEntry {
  runId?: string;
  agentId?: string;
  sessionId?: string;
  startedAt: number;
  runFooterMetrics?: BackgroundRunFooterMetrics;
  nativeFooterMetrics?: BackgroundRunFooterMetrics;
  updatedAt: number;
}

interface SessionIdentityEntry {
  sessionId: string;
  updatedAt: number;
}

export interface RunBackgroundContinuationInfo {
  active: boolean;
  yielded: boolean;
  spawnedSubagent: boolean;
  bgExecRequested: boolean;
  pendingBgCount: number;
  tasks: string[];
  yieldAcknowledgment?: string;
  yieldMessage?: string;
}

interface RunContinuationState {
  runId?: string;
  startedAt: number;
  yielded: boolean;
  spawnedSubagent: boolean;
  bgExecRequested: boolean;
  pendingBgSessions: Set<string>;
  bgTaskLabels: Map<string, string>;
  spawnedTaskLabels: string[];
  yieldAcknowledgment?: string;
  yieldMessage?: string;
  updatedAt: number;
}

const sessionIdentities = new Map<string, SessionIdentityEntry>();
const runContinuations = new Map<string, RunContinuationState>();
const runMetricsBySession = new Map<string, BackgroundRunMetricsEntry>();
const runMetricsByRunId = new Map<string, BackgroundRunMetricsEntry>();
const inFlightQueues = new Map<string, Promise<unknown>>();
const accountCfgCache = new Map<string, ClawdbotConfig>();
const idleFinalizeTimers = new Map<string, NodeJS.Timeout>();

let storePathOverride: string | null | undefined = undefined;
let idleFinalizeDelayMsOverride: number | undefined = undefined;

export function _resetBackgroundTaskCardForTesting(
  storePath?: string | null,
  options?: { idleFinalizeDelayMs?: number },
): void {
  storePathOverride = storePath;
  idleFinalizeDelayMsOverride = options?.idleFinalizeDelayMs;
  sessionIdentities.clear();
  runContinuations.clear();
  runMetricsBySession.clear();
  runMetricsByRunId.clear();
  inFlightQueues.clear();
  accountCfgCache.clear();
  clearBackgroundTaskCardTimers();
}

export function clearBackgroundTaskCardTimers(): void {
  for (const timer of idleFinalizeTimers.values()) {
    clearTimeout(timer);
  }
  idleFinalizeTimers.clear();
}

function normalizeKey(v: string | null | undefined): string {
  return (v ?? '').trim().toLowerCase();
}

function normalizeBareTarget(v: string | null | undefined): string {
  return stripFeishuTargetPrefix(v) ?? '';
}

function cleanSessionId(v: string | null | undefined): string | undefined {
  if (typeof v !== 'string') return undefined;
  const cleaned = v
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '')
    .slice(0, 128);
  return cleaned || undefined;
}

function resolveTrackerStorePath(): string | null {
  if (storePathOverride !== undefined) return storePathOverride;
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || process.env.OPENCLAW_HOME?.trim();
  if (!stateDir) return null;
  return path.join(stateDir, 'openclaw-lark', 'background-task-cards.json');
}

// ---------------------------------------------------------------------------
// Session identity cache (sessionKey -> OpenClaw native sessionId)
// ---------------------------------------------------------------------------

export function recordSessionKeyIdentity(
  sessionKey: string | null | undefined,
  sessionId: string | null | undefined,
): void {
  const sk = normalizeKey(sessionKey);
  const sid = cleanSessionId(sessionId);
  if (!sk || !sid) return;
  const now = Date.now();
  sessionIdentities.set(sk, { sessionId: sid, updatedAt: now });
  if (sessionIdentities.size > MAX_SESSION_IDENTITIES) {
    for (const [k, v] of sessionIdentities.entries()) {
      if (now - v.updatedAt > SESSION_IDENTITY_TTL_MS || sessionIdentities.size > MAX_SESSION_IDENTITIES) {
        sessionIdentities.delete(k);
        if (sessionIdentities.size <= MAX_SESSION_IDENTITIES) break;
      }
    }
  }
}

export function resolveSessionIdForKey(sessionKey: string | null | undefined): string | undefined {
  const sk = normalizeKey(sessionKey);
  if (!sk) return undefined;
  const hit = sessionIdentities.get(sk);
  if (!hit) return undefined;
  if (Date.now() - hit.updatedAt > SESSION_IDENTITY_TTL_MS) {
    sessionIdentities.delete(sk);
    return undefined;
  }
  return hit.sessionId;
}

// ---------------------------------------------------------------------------
// Per-run / per-session background continuation signal tracking
// ---------------------------------------------------------------------------

function createEmptyRunContinuationState(runId?: string, now = Date.now()): RunContinuationState {
  return {
    runId,
    startedAt: now,
    yielded: false,
    spawnedSubagent: false,
    bgExecRequested: false,
    pendingBgSessions: new Set<string>(),
    bgTaskLabels: new Map<string, string>(),
    spawnedTaskLabels: [],
    updatedAt: now,
  };
}

function getOrCreateRunContinuationState(sessionKey: string, runId?: string | null): RunContinuationState {
  const now = Date.now();
  const existing = runContinuations.get(sessionKey);
  const cleanRunId = runId?.trim() || undefined;
  if (existing && now - existing.updatedAt <= RUN_CONTINUATION_TTL_MS) {
    if (cleanRunId && existing.runId && existing.runId !== cleanRunId) {
      const fresh = createEmptyRunContinuationState(cleanRunId, now);
      runContinuations.set(sessionKey, fresh);
      return fresh;
    }
    if (cleanRunId && !existing.runId) {
      existing.runId = cleanRunId;
    }
    existing.updatedAt = now;
    return existing;
  }
  const created = createEmptyRunContinuationState(cleanRunId, now);
  runContinuations.set(sessionKey, created);
  return created;
}

function pruneRunMetricsCache(now = Date.now()): void {
  for (const [key, entry] of runMetricsBySession.entries()) {
    if (now - entry.updatedAt > RUN_CONTINUATION_TTL_MS || runMetricsBySession.size > MAX_TRACKER_ENTRIES) {
      runMetricsBySession.delete(key);
    }
  }
  for (const [key, entry] of runMetricsByRunId.entries()) {
    if (now - entry.updatedAt > RUN_CONTINUATION_TTL_MS || runMetricsByRunId.size > MAX_TRACKER_ENTRIES) {
      runMetricsByRunId.delete(key);
    }
  }
}

function getOrCreateRunMetricsEntry(params: {
  sessionKey?: string | null;
  runId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  now?: number;
}): BackgroundRunMetricsEntry | undefined {
  const now = params.now ?? Date.now();
  const sk = normalizeKey(params.sessionKey);
  const cleanRunId = params.runId?.trim() || undefined;
  if (!sk && !cleanRunId) return undefined;

  let entry = (cleanRunId ? runMetricsByRunId.get(cleanRunId) : undefined) ?? (sk ? runMetricsBySession.get(sk) : undefined);
  if (entry && now - entry.updatedAt > RUN_CONTINUATION_TTL_MS) {
    entry = undefined;
  }
  if (entry && cleanRunId && entry.runId && entry.runId !== cleanRunId) {
    entry = undefined;
  }
  if (!entry) {
    entry = {
      runId: cleanRunId,
      agentId: params.agentId?.trim() || undefined,
      sessionId: cleanSessionId(params.sessionId),
      startedAt: now,
      updatedAt: now,
    };
  } else {
    if (cleanRunId && !entry.runId) entry.runId = cleanRunId;
    if (params.agentId?.trim()) entry.agentId = params.agentId.trim();
    const sid = cleanSessionId(params.sessionId);
    if (sid) entry.sessionId = sid;
    entry.updatedAt = now;
  }

  if (sk) runMetricsBySession.set(sk, entry);
  if (cleanRunId) runMetricsByRunId.set(cleanRunId, entry);
  if (runMetricsBySession.size > MAX_TRACKER_ENTRIES || runMetricsByRunId.size > MAX_TRACKER_ENTRIES) {
    pruneRunMetricsCache(now);
  }
  return entry;
}

export function noteRunStarted(params: {
  sessionKey?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  startedAt?: number;
}): void {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return;
  if (params.sessionId) {
    recordSessionKeyIdentity(sk, params.sessionId);
  }
  const cleanRunId = params.runId?.trim() || undefined;
  if (cleanRunId) {
    const cont = getOrCreateRunContinuationState(sk, cleanRunId);
    if (typeof params.startedAt === 'number' && Number.isFinite(params.startedAt) && params.startedAt < cont.startedAt) {
      cont.startedAt = params.startedAt;
    }
  }
  const entry = getOrCreateRunMetricsEntry({
    sessionKey: sk,
    runId: cleanRunId,
    agentId: params.agentId,
    sessionId: params.sessionId,
    now: typeof params.startedAt === 'number' && Number.isFinite(params.startedAt) ? params.startedAt : Date.now(),
  });
  if (entry && typeof params.startedAt === 'number' && Number.isFinite(params.startedAt) && params.startedAt < entry.startedAt) {
    entry.startedAt = params.startedAt;
  }
}

/**
 * Observe `llm_input` / `llm_output` scalar metadata so background/cron runs
 * (which have no active StreamingCardController) still display accurate model,
 * token, cache, and elapsed footer metrics on their terminal tracking card.
 */
export function observeBackgroundRunLlmMetrics(
  phase: 'input' | 'output',
  event: Record<string, unknown> | null | undefined,
  ctx?: Record<string, unknown> | null,
): void {
  const sessionKey = (ctx?.sessionKey ?? event?.sessionKey) as string | undefined;
  const runId = (event?.runId ?? ctx?.runId) as string | undefined;
  const sessionId = cleanSessionId((event?.sessionId ?? ctx?.sessionId) as string | undefined);
  const agentId = typeof ctx?.agentId === 'string' && ctx.agentId.trim() ? ctx.agentId.trim() : undefined;
  const entry = getOrCreateRunMetricsEntry({ sessionKey, runId, agentId, sessionId });
  if (!entry) return;
  if (sessionKey && sessionId) {
    recordSessionKeyIdentity(sessionKey, sessionId);
  }

  if (phase === 'input') {
    entry.nativeFooterMetrics = undefined;
  }

  const metrics: BackgroundRunFooterMetrics = {
    ...(sessionId ? { sessionId } : entry.sessionId ? { sessionId: entry.sessionId } : {}),
  };
  const rawModel = typeof event?.model === 'string' ? event.model.trim() : '';
  const rawProvider = typeof event?.provider === 'string' ? event.provider.trim() : '';
  if (rawModel) {
    metrics.model = rawProvider && !rawModel.startsWith(`${rawProvider}/`) ? `${rawProvider}/${rawModel}` : rawModel;
  } else if (entry.runFooterMetrics?.model) {
    metrics.model = entry.runFooterMetrics.model;
  }

  if (phase === 'output') {
    const usage = event?.usage && typeof event.usage === 'object' ? (event.usage as Record<string, unknown>) : undefined;
    const fieldMap: Array<[keyof BackgroundRunFooterMetrics, string]> = [
      ['inputTokens', 'input'],
      ['outputTokens', 'output'],
      ['cacheRead', 'cacheRead'],
      ['cacheWrite', 'cacheWrite'],
    ];
    for (const [targetKey, sourceKey] of fieldMap) {
      const value = usage?.[sourceKey];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        (metrics as Record<string, unknown>)[targetKey] = value;
      }
    }
  }

  entry.runFooterMetrics = metrics;
}

/**
 * Observe `codex_app_server.usage` last-request snapshots for background runs.
 */
export function observeBackgroundRunUsageEvent(event: Record<string, unknown> | null | undefined): void {
  if (!event || event.stream !== 'codex_app_server.usage') return;
  const data = event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>) : undefined;
  if (!data || data.phase !== 'last_request') return;
  const sessionId = cleanSessionId(data.sessionId as string | undefined);
  if (!sessionId) return;
  const required = ['promptTokens', 'inputTokens', 'cacheRead', 'outputTokens'] as const;
  if (!required.every((k) => typeof data[k] === 'number' && Number.isSafeInteger(data[k]) && (data[k] as number) >= 0)) {
    return;
  }
  if ((data.inputTokens as number) + (data.cacheRead as number) !== (data.promptTokens as number)) {
    return;
  }
  const sessionKey = (event.sessionKey ?? data.sessionKey) as string | undefined;
  const runId = (event.runId ?? data.runId) as string | undefined;
  const agentId = typeof data.agentId === 'string' ? data.agentId : undefined;
  const entry = getOrCreateRunMetricsEntry({ sessionKey, runId, agentId, sessionId });
  if (!entry) return;
  if (sessionKey) {
    recordSessionKeyIdentity(sessionKey, sessionId);
  }
  entry.nativeFooterMetrics = {
    sessionId,
    model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined,
    inputTokens: data.inputTokens as number,
    outputTokens: data.outputTokens as number,
    cacheRead: data.cacheRead as number,
    promptTokens: data.promptTokens as number,
    usageScope: 'last_request',
    ...(typeof data.contextTokens === 'number' && Number.isSafeInteger(data.contextTokens) && data.contextTokens > 0
      ? { contextTokens: data.contextTokens }
      : {}),
  };
}

function lookupRunMetricsEntry(params: {
  sessionKey?: string | null;
  runId?: string | null;
}): BackgroundRunMetricsEntry | undefined {
  const now = Date.now();
  const cleanRunId = params.runId?.trim() || undefined;
  const sk = normalizeKey(params.sessionKey);
  if (cleanRunId) {
    const byRun = runMetricsByRunId.get(cleanRunId);
    if (byRun && now - byRun.updatedAt <= RUN_CONTINUATION_TTL_MS) {
      return byRun;
    }
  }
  if (sk) {
    const bySession = runMetricsBySession.get(sk);
    if (bySession && now - bySession.updatedAt <= RUN_CONTINUATION_TTL_MS) {
      if (!cleanRunId || !bySession.runId || bySession.runId === cleanRunId) {
        return bySession;
      }
    }
  }
  return undefined;
}

function resolveRunStartedAt(params: { sessionKey?: string | null; runId?: string | null }): number | undefined {
  const metricsEntry = lookupRunMetricsEntry(params);
  if (metricsEntry?.startedAt) return metricsEntry.startedAt;
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return undefined;
  const cont = runContinuations.get(sk);
  const cleanRunId = params.runId?.trim() || undefined;
  if (
    cont &&
    Date.now() - cont.updatedAt <= RUN_CONTINUATION_TTL_MS &&
    (!cleanRunId || !cont.runId || cont.runId === cleanRunId)
  ) {
    return cont.startedAt;
  }
  return undefined;
}

function extractAgentIdFromSessionKey(sessionKey?: string | null): string | undefined {
  const match = /^agent:([^:]+):/i.exec((sessionKey ?? '').trim());
  return match?.[1]?.trim() || undefined;
}

function tryGetLarkRuntime(): Record<string, any> | undefined {
  try {
    return LarkClient.runtime as unknown as Record<string, any>;
  } catch {
    return undefined;
  }
}

async function loadBackgroundSessionStoreMetrics(params: {
  cfg: ClawdbotConfig;
  agentId: string;
  sessionKey: string;
}): Promise<BackgroundRunFooterMetrics | undefined> {
  try {
    const runtime = tryGetLarkRuntime();
    if (!runtime) return undefined;
    const cfgWithSession = params.cfg as Record<string, any>;
    const sessionStorePath = cfgWithSession?.sessions?.store ?? cfgWithSession?.session?.store;
    const key = params.sessionKey.trim().toLowerCase();
    const defaultAgentId = tryResolveDefaultAgentId(params.cfg);
    const fallbackKey = defaultAgentId ? key.replace(/^(agent):[^:]+:/, `$1:${defaultAgentId}:`) : key;
    const candidateKeys = fallbackKey !== key ? [key, fallbackKey] : [key];

    const toMetrics = (entry: Record<string, unknown>): BackgroundRunFooterMetrics => ({
      inputTokens: typeof entry.inputTokens === 'number' ? entry.inputTokens : undefined,
      outputTokens: typeof entry.outputTokens === 'number' ? entry.outputTokens : undefined,
      cacheRead: typeof entry.cacheRead === 'number' ? entry.cacheRead : undefined,
      cacheWrite: typeof entry.cacheWrite === 'number' ? entry.cacheWrite : undefined,
      totalTokens: typeof entry.totalTokens === 'number' ? entry.totalTokens : undefined,
      totalTokensFresh: typeof entry.totalTokensFresh === 'boolean' ? entry.totalTokensFresh : undefined,
      contextTokens: typeof entry.contextTokens === 'number' ? entry.contextTokens : undefined,
      model: typeof entry.model === 'string' ? entry.model : undefined,
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : undefined,
    });

    if (typeof readSessionEntryAsync === 'function' && !runtime.agent?.session?.loadSessionStore) {
      const entry = await readSessionEntryAsync({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
      });
      if (entry && typeof entry === 'object') {
        return toMetrics(entry as Record<string, unknown>);
      }
      return undefined;
    }

    const sessionApi = runtime.agent?.session;
    if (sessionApi?.resolveStorePath && sessionApi?.loadSessionStore) {
      const storePath = sessionApi.resolveStorePath(sessionStorePath, { agentId: params.agentId });
      const store = sessionApi.loadSessionStore(storePath);
      for (const candidate of candidateKeys) {
        const val = store?.[candidate];
        if (val && typeof val === 'object') {
          return toMetrics(val as Record<string, unknown>);
        }
      }
      return undefined;
    }

    const channelSession = runtime.channel?.session;
    if (!channelSession?.resolveStorePath) return undefined;
    const storePath = channelSession.resolveStorePath(sessionStorePath, { agentId: params.agentId });
    const raw = await fsp.readFile(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    const store = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    for (const candidate of candidateKeys) {
      const val = store[candidate];
      if (val && typeof val === 'object') {
        return toMetrics(val as Record<string, unknown>);
      }
    }
    return undefined;
  } catch (err) {
    log.debug(`background footer metrics lookup failed: ${String(err)}`);
    return undefined;
  }
}

export async function resolveBackgroundFooterMetrics(params: {
  cfg: ClawdbotConfig;
  sessionKey: string;
  runId?: string;
  sessionId?: string;
  resolvedFooter: Required<FeishuFooterConfig>;
}): Promise<BackgroundRunFooterMetrics | undefined> {
  const { cfg, sessionKey, runId, sessionId, resolvedFooter } = params;
  const needsStoreMetrics =
    resolvedFooter.tokens ||
    resolvedFooter.cache ||
    resolvedFooter.context ||
    resolvedFooter.model ||
    resolvedFooter.sessionId;
  if (!needsStoreMetrics) {
    return sessionId ? { sessionId } : undefined;
  }

  const cached = lookupRunMetricsEntry({ sessionKey, runId });
  const agentId =
    cached?.agentId ?? extractAgentIdFromSessionKey(sessionKey) ?? tryResolveDefaultAgentId(cfg) ?? 'main';

  let rawMetrics: BackgroundRunFooterMetrics | undefined;
  const runFooter = cached?.runFooterMetrics;
  const nativeFooter = cached?.nativeFooterMetrics;

  if (runFooter) {
    const observed: BackgroundRunFooterMetrics = { ...runFooter };
    const sameNativeModel =
      nativeFooter?.model &&
      observed.model &&
      (observed.model === nativeFooter.model || observed.model.endsWith(`/${nativeFooter.model}`));
    const sameNativeUsage = (['inputTokens', 'outputTokens', 'cacheRead'] as const).every(
      (key) => observed[key] === undefined || observed[key] === nativeFooter?.[key],
    );
    if (nativeFooter && nativeFooter.sessionId === observed.sessionId && sameNativeModel && sameNativeUsage) {
      Object.assign(observed, nativeFooter, { model: observed.model });
      rawMetrics = observed;
    } else {
      if (
        resolvedFooter.context &&
        typeof observed.inputTokens === 'number' &&
        Number.isSafeInteger(observed.inputTokens) &&
        typeof observed.outputTokens === 'number' &&
        Number.isSafeInteger(observed.outputTokens)
      ) {
        const stored = await loadBackgroundSessionStoreMetrics({ cfg, agentId, sessionKey });
        const sameModel =
          stored?.model &&
          observed.model &&
          (observed.model === stored.model || observed.model.endsWith(`/${stored.model}`));
        const sameUsage =
          (observed.inputTokens === undefined || stored?.inputTokens === observed.inputTokens) &&
          (observed.outputTokens === undefined || stored?.outputTokens === observed.outputTokens) &&
          (observed.cacheRead === undefined ||
            stored?.cacheRead === observed.cacheRead ||
            (typeof stored?.cacheRead === 'number' &&
              Number.isSafeInteger(stored.cacheRead) &&
              stored.cacheRead >= 0 &&
              stored.cacheRead <= observed.cacheRead));
        if (
          stored?.sessionId === observed.sessionId &&
          sameModel &&
          sameUsage &&
          stored.totalTokensFresh === true &&
          typeof stored.totalTokens === 'number' &&
          Number.isSafeInteger(stored.totalTokens) &&
          stored.totalTokens >= 0 &&
          typeof stored.contextTokens === 'number' &&
          Number.isSafeInteger(stored.contextTokens) &&
          stored.contextTokens > 0
        ) {
          observed.totalTokens = stored.totalTokens;
          observed.totalTokensFresh = true;
          observed.contextTokens = stored.contextTokens;
        }
      }
      rawMetrics = observed;
    }
  } else if (nativeFooter) {
    rawMetrics = { ...nativeFooter };
  } else {
    const stored = await loadBackgroundSessionStoreMetrics({ cfg, agentId, sessionKey });
    if (stored && sessionId && stored.sessionId && stored.sessionId !== sessionId) {
      rawMetrics = { sessionId };
    } else {
      rawMetrics = stored ?? (sessionId ? { sessionId } : undefined);
    }
  }

  if (rawMetrics && !rawMetrics.sessionId && sessionId) {
    rawMetrics = { ...rawMetrics, sessionId };
  } else if (!rawMetrics && sessionId) {
    rawMetrics = { sessionId };
  }

  const nativeCodex = !runFooter && Boolean(nativeFooter) && rawMetrics?.model === nativeFooter?.model;
  return withFooterModelDisplay(rawMetrics, cfg, { nativeCodex }) as BackgroundRunFooterMetrics | undefined;
}

export function resolveBackgroundFeedbackConfig(
  cfg: ClawdbotConfig,
  accountId?: string,
): { enabled: boolean; accountId: string; config: ResolvedFeedbackConfig } {
  const account = getLarkAccount(cfg, accountId);
  const resolvedAccountId = account.accountId;
  const feedbackCfg = resolveFeedbackConfig(cfg, resolvedAccountId);
  return {
    enabled: feedbackCfg.enabled === true,
    accountId: resolvedAccountId,
    config: feedbackCfg,
  };
}

function canOpenBackgroundFeedbackStore(params: {
  cfg: ClawdbotConfig;
  accountId: string;
  feedbackConfig: ResolvedFeedbackConfig;
}): boolean {
  if (!params.feedbackConfig.enabled) return false;
  try {
    return Boolean(
      getFeedbackStore({
        cfg: params.cfg,
        accountId: params.accountId,
        feedbackConfig: params.feedbackConfig,
        runtime: tryGetLarkRuntime(),
      }),
    );
  } catch (err) {
    log.debug(`background task feedback store unavailable: ${String(err)}`);
    return false;
  }
}

function persistBackgroundTaskFeedbackTurn(params: {
  cfg: ClawdbotConfig;
  accountId: string;
  feedbackConfig: ResolvedFeedbackConfig;
  turnId: string;
  sessionKey: string;
  sessionId?: string;
  runId?: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  answerMessageId: string;
  answerText: string;
  cardSequence: number;
  startedAtMs: number;
  completedAtMs: number;
}): boolean {
  if (!params.feedbackConfig.enabled || !params.answerMessageId) return false;
  const scope = parseFeishuSessionScope(params.sessionKey);
  const chatType = scope?.kind === 'direct' ? 'p2p' : scope?.kind === 'group' ? 'group' : undefined;
  const agentId =
    extractAgentIdFromSessionKey(params.sessionKey) ?? tryResolveDefaultAgentId(params.cfg) ?? undefined;
  const promptMessageId =
    params.replyToMessageId?.trim() || (params.runId?.trim() ? `bg:${params.runId.trim()}` : `bg:${params.turnId}`);
  const runtime = tryGetLarkRuntime();
  try {
    registerFeedbackTurn({
      cfg: params.cfg,
      feedbackConfig: params.feedbackConfig,
      runtime,
      turnId: params.turnId,
      channel: 'feishu',
      accountId: params.accountId,
      agentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      runId: params.runId,
      chatId: params.chatId,
      threadId: params.threadId,
      chatType,
      promptMessageId,
      promptText: '[后台任务追踪]',
      status: 'active',
      startedAtMs: params.startedAtMs,
    });
    finalizeFeedbackTurn({
      cfg: params.cfg,
      feedbackConfig: params.feedbackConfig,
      runtime,
      turnId: params.turnId,
      accountId: params.accountId,
      agentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      runId: params.runId,
      chatId: params.chatId,
      answerMessageId: params.answerMessageId,
      answerText: params.answerText,
      status: 'completed',
      completedAtMs: params.completedAtMs,
      cardSequence: params.cardSequence,
    });
    return true;
  } catch (err) {
    log.warn(`background task feedback persistence failed (turnId=${params.turnId}): ${String(err)}`);
    return false;
  }
}

function extractResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  const obj = result as Record<string, unknown>;
  if (typeof obj.text === 'string') return obj.text;
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
          return (item as Record<string, unknown>).text as string;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  try {
    return JSON.stringify(result).slice(0, 2000);
  } catch {
    return '';
  }
}

function extractResultDetails(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const obj = result as Record<string, unknown>;
  if (obj.details && typeof obj.details === 'object' && !Array.isArray(obj.details)) {
    return obj.details as Record<string, unknown>;
  }
  return obj;
}

const STILL_RUNNING_EXEC_RE =
  /Command still running\s*\(session\s+([A-Za-z0-9._:-]+)|Background\s+(?:exec|process|session)\b[^\n]{0,80}\b(?:started|running)/i;
const EXEC_SESSION_ID_RE = /\bsession(?:\s+id)?\s*[=:\s]\s*([A-Za-z0-9._:-]{2,64})\b/i;
const PROCESS_TERMINAL_RE = /Process exited|killed|terminated|not found|no such session|completed|exited with code/i;
const SILENT_ACK_RE = /^(?:NO_REPLY|HEARTBEAT_OK)$/i;
const INTERNAL_YIELD_WARNING_RE = /^⚠️?\s*Turn yielded without a continuation source\b/i;
const BACKGROUND_PENDING_NOTICE_RE =
  /后台任务执行中|仍在后台(?:执行|处理|运行)|正在后台(?:执行|运行|查询|处理)|完成后(?:结果)?将自动同步|完成后会自动同步|自动同步到本会话/u;
const TQS_JOB_ID_RE =
  /(?:^|[\s{,"'(])(?:job[_-]?id|query[_-]?id|task[_-]?id|--job-id|--query-id|tqs\s+(?:job|query|status|result|wait)(?:\s+id)?)(?:["'\s:=#]+)(\d{7,12})\b/gi;
const TQS_CLI_JOB_ID_RE =
  /\btqs(?:_query\.py)?\s+(?:query\s+)?(?:status|result|wait|get|cancel)\s+(?:--[a-z-]+\s+\S+\s+)*(\d{7,12})\b/gi;
const TQS_JSON_ID_RE = /"id"\s*:\s*"?(\d{7,12})"?\b/g;
const BABI_TABLE_RE = /\b((?:data|dm|dwd|dws|ads|ods|dim)_babi\.[A-Za-z0-9_]+)\b/i;
const GENERIC_BG_TASK_LABEL_RE = /^后台命令(?:任务|（[^）]+）)$/;
const LOCAL_PATH_RE = /(?:\/(?:opt|data\d*|home|root|tmp|var|etc|Users|workspace)\/[^\s"'`,，。；;）)]+)/g;

function normalizeActionToolId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/^openclaw:core:/, '');
}

function unwrapActionParams(
  toolName: string | undefined,
  params?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const lower = (toolName ?? '').trim().toLowerCase();
  if (lower === 'dispatch_action' || lower === 'tool_dispatch') {
    for (const key of ['args', 'arguments', 'input', 'params']) {
      const inner = params[key];
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return inner as Record<string, unknown>;
      }
    }
  }
  return params;
}

function resolveEffectiveToolName(
  toolName: string | undefined,
  params?: Record<string, unknown>,
  result?: unknown,
): string {
  const lower = (toolName ?? '').trim().toLowerCase();
  if (!lower) return '';
  if (lower === 'dispatch_action' || lower === 'tool_dispatch') {
    const fromParams = normalizeActionToolId(params?.id ?? params?.tool ?? params?.name);
    if (fromParams) return fromParams;
    const details = extractResultDetails(result);
    const toolObj = details?.tool && typeof details.tool === 'object' ? (details.tool as Record<string, unknown>) : undefined;
    const fromResult = normalizeActionToolId(toolObj?.name ?? toolObj?.id);
    if (fromResult) return fromResult;
  }
  return lower;
}

function cleanUserFacingYieldString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || SILENT_ACK_RE.test(trimmed) || INTERNAL_YIELD_WARNING_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function extractYieldField(
  event: {
    toolName?: string;
    params?: Record<string, unknown>;
    result?: unknown;
  },
  keys: string[],
): string | undefined {
  const effectiveParams = unwrapActionParams(event?.toolName, event?.params);
  for (const source of [effectiveParams, event?.params, extractResultDetails(event?.result)]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      const value = cleanUserFacingYieldString(source[key]);
      if (value) return value;
    }
  }
  const text = extractResultText(event?.result).trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      for (const key of keys) {
        const value = cleanUserFacingYieldString(parsed?.[key]);
        if (value) return value;
      }
    } catch {
      // ignore non-JSON tool result text
    }
  }
  return undefined;
}

function extractYieldAcknowledgment(event: {
  toolName?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}): string | undefined {
  return extractYieldField(event, ['acknowledgment']);
}

function extractYieldMessage(event: {
  toolName?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}): string | undefined {
  return extractYieldField(event, ['message', 'reason', 'summary']);
}

function sanitizeTaskSnippet(raw: unknown, maxLen = 48): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  let cleaned = redactInlineSecrets(firstLine);
  cleaned = cleaned.replace(LOCAL_PATH_RE, (matched) => {
    const base = path.posix.basename(matched);
    return /\.(?:py|sh|mjs|js|ts|sql)$/i.test(base) ? base : '';
  });
  cleaned = cleaned
    .replace(/https?:\/\/[^\s"'`<>）)]+/gi, '')
    .replace(/[*`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[：:，,；;、.\-–—\s]+|[：:，,；;、.\s]+$/g, '')
    .trim();
  if (!cleaned || SILENT_ACK_RE.test(cleaned) || INTERNAL_YIELD_WARNING_RE.test(cleaned)) {
    return undefined;
  }
  return truncateText(cleaned, maxLen);
}

function extractRegexIds(text: string, regex: RegExp, limit = 2): string[] {
  const seen = new Set<string>();
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const id = match[1]?.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      if (seen.size >= limit) break;
    }
  }
  return [...seen];
}

function extractTqsJobIds(command: string, resultText: string): string[] {
  const found: string[] = [];
  const pushAll = (ids: string[]) => {
    for (const id of ids) {
      if (!found.includes(id)) {
        found.push(id);
        if (found.length >= 2) return;
      }
    }
  };
  pushAll(extractRegexIds(resultText, TQS_JOB_ID_RE, 2));
  if (found.length < 2) pushAll(extractRegexIds(command, TQS_JOB_ID_RE, 2));
  if (found.length < 2) pushAll(extractRegexIds(command, TQS_CLI_JOB_ID_RE, 2));
  if (found.length === 0) pushAll(extractRegexIds(resultText, TQS_JSON_ID_RE, 2));
  return found;
}

function describeBackgroundExecTask(
  params?: Record<string, unknown>,
  resultText = '',
  bgSessionId?: string,
): string {
  const command =
    typeof params?.command === 'string'
      ? params.command
      : typeof params?.cmd === 'string'
        ? params.cmd
        : '';
  const combined = `${command}\n${resultText}`;

  if (/\btqs\b|tqs[_-]|billing-hive-tqs/i.test(combined)) {
    const jobIds = extractTqsJobIds(command, resultText);
    if (jobIds.length > 0) {
      return `TQS 查询（${jobIds.join('、')}）`;
    }
    const tableMatch = BABI_TABLE_RE.exec(combined);
    if (tableMatch?.[1]) {
      return `TQS 查询（${tableMatch[1]}）`;
    }
    return 'TQS 异步查询';
  }

  if (/transparency[_-]?verify|cost[_-]?transparency|billing-cost-transparency|\blmdi\b/i.test(combined)) {
    const modelMatch = /(?:--model[_-]?id|model[_-]?id)["'\s:=]+([0-9A-Za-z._-]{1,32})/i.exec(combined);
    const versionMatch = /(?:--version|version_id|model[_-]?version)["'\s:=]+([0-9A-Za-z._-]{1,24})/i.exec(combined);
    if (modelMatch?.[1] && versionMatch?.[1]) {
      return `透明化验证（模型 ${modelMatch[1]}/${versionMatch[1]}）`;
    }
    if (modelMatch?.[1]) {
      return `透明化验证（模型 ${modelMatch[1]}）`;
    }
    return '透明化验证任务';
  }

  if (/charge[_-]?item.*export|budget.*export|billing-budget/i.test(combined)) {
    return '预算计费项导出任务';
  }

  if (/clickhouse|bytehouse|\bch[_-]?query\b/i.test(combined)) {
    const tableMatch = BABI_TABLE_RE.exec(combined);
    return tableMatch?.[1] ? `ClickHouse 查询（${tableMatch[1]}）` : 'ClickHouse 查询';
  }

  if (/\bdorado\b|\bleapcli\b|\bmegatron\b|spark[_-]?history|spark[_-]?submit/i.test(combined)) {
    const taskMatch = /(?:task[_-]?id|instance[_-]?id|app[_-]?id)["'\s:=]+([0-9A-Za-z._-]{4,32})/i.exec(combined);
    return taskMatch?.[1] ? `Dorado/Spark 任务（${taskMatch[1]}）` : 'Dorado/Spark 排查任务';
  }

  if (/\brds[_-]?query\b|billing-rds|\bmysql\b/i.test(combined)) {
    return 'RDS 数据查询';
  }

  if (/lark[_-]deliver|lark-cli|\barchify\b|diagram-design/i.test(combined)) {
    return '飞书交付物/图表任务';
  }

  const bytedcliMatch = /\bbytedcli\s+(?:--[a-z-]+\s+)*([a-z][a-z0-9_-]{1,24})\b/i.exec(command);
  if (bytedcliMatch?.[1]) {
    return `bytedcli ${bytedcliMatch[1]} 后台任务`;
  }

  const babiCliMatch = /\bbabi(?:-cli)?\s+([a-z][a-z0-9_-]{1,24})\b/i.exec(command);
  if (babiCliMatch?.[1]) {
    return `babi-cli ${babiCliMatch[1]} 后台任务`;
  }

  const scriptMatch = /(?:python3?|node|bash|sh)\s+(?:[^\s;|&]*\/)?([A-Za-z0-9._-]+\.(?:py|mjs|js|sh))\b/.exec(command);
  if (scriptMatch?.[1]) {
    return `后台脚本（${scriptMatch[1]}）`;
  }

  const cleanSession = bgSessionId?.trim();
  if (cleanSession && /^[A-Za-z0-9._:-]{2,32}$/.test(cleanSession) && !/^(?:bg-exec|call_|tool_|__)/i.test(cleanSession)) {
    return `后台命令（${cleanSession}）`;
  }
  return '后台命令任务';
}

function describeSpawnedSubagentTask(params?: Record<string, unknown>, result?: unknown): string {
  const details = extractResultDetails(result);
  const candidates = [
    params?.label,
    params?.taskName,
    params?.name,
    params?.role,
    details?.label,
    details?.taskName,
    params?.task,
    params?.prompt,
  ];
  for (const candidate of candidates) {
    const cleaned = sanitizeTaskSnippet(candidate, 40);
    if (cleaned) {
      return cleaned.startsWith('子任务') ? cleaned : `子任务：${cleaned}`;
    }
  }
  return '后台子任务';
}

function describeYieldMessageFallback(yieldMessage?: string): string | undefined {
  if (!yieldMessage) return undefined;
  if (/\btqs\b|tqs[_-]|billing-hive-tqs/i.test(yieldMessage)) {
    return describeBackgroundExecTask(undefined, yieldMessage);
  }
  return sanitizeTaskSnippet(yieldMessage, 56);
}

function addUniqueTask(target: string[], label: string | undefined, maxCount = 4): void {
  if (!label || target.includes(label) || target.length >= maxCount) return;
  target.push(label);
}

export function observeBackgroundContinuationToolStart(
  event: { toolName?: string; toolCallId?: string; params?: Record<string, unknown>; runId?: string },
  ctx?: { sessionKey?: string; runId?: string; sessionId?: string },
): void {
  const sk = normalizeKey(ctx?.sessionKey);
  if (!sk) return;
  if (ctx?.sessionId) recordSessionKeyIdentity(sk, ctx.sessionId);
  const toolName = resolveEffectiveToolName(event?.toolName, event?.params);
  if (!toolName) return;
  const effectiveParams = unwrapActionParams(event?.toolName, event?.params);
  const state = getOrCreateRunContinuationState(sk, event?.runId ?? ctx?.runId);

  if (toolName === 'sessions_yield') {
    state.yielded = true;
    const ack = extractYieldAcknowledgment(event);
    if (ack) state.yieldAcknowledgment = ack;
    const msg = extractYieldMessage(event);
    if (msg) state.yieldMessage = msg;
  } else if (toolName === 'sessions_spawn') {
    state.spawnedSubagent = true;
    addUniqueTask(state.spawnedTaskLabels, describeSpawnedSubagentTask(effectiveParams));
  } else if ((toolName === 'exec' || toolName === 'bash') && effectiveParams?.background === true) {
    state.bgExecRequested = true;
    const pendingKey = (typeof event.toolCallId === 'string' && event.toolCallId.trim()) || '__bg_exec_pending__';
    state.bgTaskLabels.set(pendingKey, describeBackgroundExecTask(effectiveParams));
  }
}

export function observeBackgroundContinuationToolResult(
  event: {
    toolName?: string;
    toolCallId?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
    runId?: string;
  },
  ctx?: { sessionKey?: string; runId?: string; sessionId?: string },
): void {
  const sk = normalizeKey(ctx?.sessionKey);
  if (!sk) return;
  if (ctx?.sessionId) recordSessionKeyIdentity(sk, ctx.sessionId);
  const toolName = resolveEffectiveToolName(event?.toolName, event?.params, event?.result);
  if (!toolName) return;
  const effectiveParams = unwrapActionParams(event?.toolName, event?.params);
  const state = getOrCreateRunContinuationState(sk, event?.runId ?? ctx?.runId);

  if (toolName === 'sessions_yield' && !event.error) {
    state.yielded = true;
    const ack = extractYieldAcknowledgment(event);
    if (ack) state.yieldAcknowledgment = ack;
    const msg = extractYieldMessage(event);
    if (msg) state.yieldMessage = msg;
    return;
  }
  if (toolName === 'sessions_spawn' && !event.error) {
    state.spawnedSubagent = true;
    addUniqueTask(state.spawnedTaskLabels, describeSpawnedSubagentTask(effectiveParams, event.result));
    return;
  }

  if (toolName === 'exec' || toolName === 'bash') {
    state.bgExecRequested = false;
    const pendingKey = (typeof event.toolCallId === 'string' && event.toolCallId.trim()) || '__bg_exec_pending__';
    state.bgTaskLabels.delete(pendingKey);
    state.bgTaskLabels.delete('__bg_exec_pending__');
    if (event.error) return;
    const details = extractResultDetails(event.result);
    const status = typeof details?.status === 'string' ? details.status.trim().toLowerCase() : '';
    const resultText = extractResultText(event.result);
    const runningMatch = STILL_RUNNING_EXEC_RE.exec(resultText);
    const backgroundStarted =
      effectiveParams?.background === true &&
      status !== 'completed' &&
      status !== 'exited' &&
      status !== 'failed' &&
      status !== 'error' &&
      details?.exitCode == null;
    if (status === 'running' || status === 'backgrounded' || status === 'started' || runningMatch || backgroundStarted) {
      const bgSessionId =
        (typeof details?.sessionId === 'string' && details.sessionId.trim()) ||
        (runningMatch?.[1] && runningMatch[1].trim()) ||
        (EXEC_SESSION_ID_RE.exec(resultText)?.[1]?.trim()) ||
        (typeof event.toolCallId === 'string' && event.toolCallId.trim()) ||
        'bg-exec';
      state.pendingBgSessions.add(bgSessionId);
      state.bgTaskLabels.set(bgSessionId, describeBackgroundExecTask(effectiveParams, resultText, bgSessionId));
    }
    return;
  }

  if (toolName === 'process') {
    const targetSessionId = typeof effectiveParams?.sessionId === 'string' ? effectiveParams.sessionId.trim() : '';
    if (!targetSessionId) return;
    const action = typeof effectiveParams?.action === 'string' ? effectiveParams.action.trim().toLowerCase() : '';
    const details = extractResultDetails(event.result);
    const status = typeof details?.status === 'string' ? details.status.trim().toLowerCase() : '';
    const resultText = extractResultText(event.result);
    if (
      action === 'kill' ||
      action === 'remove' ||
      (status && status !== 'running') ||
      PROCESS_TERMINAL_RE.test(resultText)
    ) {
      state.pendingBgSessions.delete(targetSessionId);
      state.bgTaskLabels.delete(targetSessionId);
    }
  }
}

export function markRunBackgroundContinuation(params: {
  sessionKey?: string | null;
  runId?: string | null;
}): void {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return;
  const state = getOrCreateRunContinuationState(sk, params.runId);
  state.yielded = true;
}

export function getRunBackgroundContinuationInfo(params: {
  sessionKey?: string | null;
  runId?: string | null;
}): RunBackgroundContinuationInfo {
  const empty: RunBackgroundContinuationInfo = {
    active: false,
    yielded: false,
    spawnedSubagent: false,
    bgExecRequested: false,
    pendingBgCount: 0,
    tasks: [],
  };
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return empty;
  const state = runContinuations.get(sk);
  if (!state) return empty;
  if (Date.now() - state.updatedAt > RUN_CONTINUATION_TTL_MS) {
    runContinuations.delete(sk);
    return empty;
  }
  const cleanRunId = params.runId?.trim() || undefined;
  if (cleanRunId && state.runId && state.runId !== cleanRunId) {
    return empty;
  }
  const active = state.yielded || state.spawnedSubagent || state.bgExecRequested || state.pendingBgSessions.size > 0;
  if (!active) return empty;

  const tasks: string[] = [];
  for (const label of state.bgTaskLabels.values()) {
    addUniqueTask(tasks, label);
  }
  for (const label of state.spawnedTaskLabels) {
    addUniqueTask(tasks, label);
  }
  const onlyGeneric = tasks.length === 0 || tasks.every((label) => GENERIC_BG_TASK_LABEL_RE.test(label));
  if (onlyGeneric && state.yieldMessage) {
    const yieldFallback = describeYieldMessageFallback(state.yieldMessage);
    if (yieldFallback && !GENERIC_BG_TASK_LABEL_RE.test(yieldFallback)) {
      tasks.splice(0, tasks.length, yieldFallback);
    }
  }

  return {
    active: true,
    yielded: state.yielded,
    spawnedSubagent: state.spawnedSubagent,
    bgExecRequested: state.bgExecRequested,
    pendingBgCount: state.pendingBgSessions.size,
    tasks,
    yieldAcknowledgment: state.yieldAcknowledgment,
    yieldMessage: state.yieldMessage,
  };
}

export function hasRunBackgroundContinuation(params: {
  sessionKey?: string | null;
  runId?: string | null;
}): boolean {
  return getRunBackgroundContinuationInfo(params).active;
}

export function hasBackgroundPendingNotice(text: string): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  return BACKGROUND_PENDING_NOTICE_RE.test(text);
}

export function formatBackgroundTasksSummary(tasks: string[]): string {
  const unique: string[] = [];
  for (const item of tasks) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
  }
  if (unique.length === 0) return '';
  if (unique.length <= 3) return unique.join('、');
  return `${unique.slice(0, 3).join('、')} 等 ${unique.length} 项任务`;
}

export function formatBackgroundPendingNotice(info?: RunBackgroundContinuationInfo | null): string {
  const taskSummary = info?.tasks?.length ? formatBackgroundTasksSummary(info.tasks) : '';
  if (taskSummary) {
    return `⏳ **后台任务执行中**：当前正在后台执行 **${taskSummary}**，完成后结果会自动同步到本会话，无需重复提问。`;
  }
  if ((info?.pendingBgCount ?? 0) > 1) {
    return `⏳ **后台任务执行中**：当前有 ${info!.pendingBgCount} 个后台任务正在执行，完成后结果会自动同步到本会话，无需重复提问。`;
  }
  return '⏳ **后台任务执行中**：相关查询或子任务仍在后台处理，完成后结果会自动同步到本会话，无需重复提问。';
}

// ---------------------------------------------------------------------------
// Persistent tracker card store
// ---------------------------------------------------------------------------

function loadRecords(now = Date.now()): BackgroundTaskCardRecord[] {
  const filePath = resolveTrackerStorePath();
  if (!filePath) return [];
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BackgroundTaskCardRecord =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof item.sessionKey === 'string' &&
            typeof item.chatId === 'string' &&
            typeof item.cardId === 'string' &&
            typeof item.updatedAt === 'number' &&
            now - item.updatedAt <= TRACKER_TTL_MS &&
            Array.isArray(item.entries),
        ),
    );
  } catch (err) {
    log.warn(`failed to read background task card store: ${String(err)}`);
    return [];
  }
}

function writeRecords(records: BackgroundTaskCardRecord[]): void {
  const filePath = resolveTrackerStorePath();
  if (!filePath) return;
  try {
    const trimmed = records.slice(-MAX_TRACKER_ENTRIES);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(trimmed, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    log.warn(`failed to persist background task card store: ${String(err)}`);
  }
}

// In-memory mirror so tracker cards still work cleanly in tests or when OPENCLAW_STATE_DIR is unset.
const memoryRecords = new Map<string, BackgroundTaskCardRecord>();

function scopeMemoryKey(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
}): string {
  const sk = normalizeKey(params.sessionKey);
  if (sk) return `sk:${sk}`;
  return `chat:${(params.accountId ?? '').trim()}|${normalizeBareTarget(params.chatId)}|${params.threadId?.trim() || ''}`;
}

function matchesTrackerTargetChat(
  rec: Pick<BackgroundTaskCardRecord, 'sessionKey' | 'chatId'>,
  chat: string,
  exactSessionMatch: boolean,
): boolean {
  if (!chat) return true;
  const chatLower = chat.toLowerCase();
  if (rec.chatId.toLowerCase() === chatLower) return true;
  const scope = parseFeishuSessionScope(rec.sessionKey);
  if (scope?.kind !== 'direct') return false;
  const scopeTargetLower = scope.targetId.toLowerCase();
  if (scopeTargetLower === chatLower) return true;
  if (exactSessionMatch && rec.chatId.toLowerCase() === scopeTargetLower && chatLower.startsWith('oc_')) {
    return true;
  }
  return false;
}

function findActiveRecord(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
}): BackgroundTaskCardRecord | undefined {
  const now = Date.now();
  const sk = normalizeKey(params.sessionKey);
  const acc = (params.accountId ?? '').trim();
  const chat = normalizeBareTarget(params.chatId);
  const thread = params.threadId?.trim() || '';

  const filePath = resolveTrackerStorePath();
  const records = filePath ? loadRecords(now) : Array.from(memoryRecords.values()).filter((r) => now - r.updatedAt <= TRACKER_TTL_MS);

  if (sk) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec.sessionKey === sk && matchesTrackerTargetChat(rec, chat, true) && (!acc || rec.accountId === acc)) {
        return rec;
      }
    }
  }
  const queryScope = sk ? parseFeishuSessionScope(sk) : undefined;
  if (chat) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (queryScope) {
        const recScope = parseFeishuSessionScope(rec.sessionKey);
        if (
          recScope &&
          (recScope.kind !== queryScope.kind ||
            recScope.targetId.toLowerCase() !== queryScope.targetId.toLowerCase() ||
            (recScope.threadId ?? '') !== (queryScope.threadId ?? ''))
        ) {
          continue;
        }
      }
      if (matchesTrackerTargetChat(rec, chat, false) && (!acc || rec.accountId === acc) && (rec.threadId ?? '') === thread) {
        return rec;
      }
    }
  }
  return undefined;
}

function saveActiveRecord(record: BackgroundTaskCardRecord): void {
  const now = Date.now();
  const normalized: BackgroundTaskCardRecord = {
    ...record,
    sessionKey: normalizeKey(record.sessionKey),
    accountId: (record.accountId ?? '').trim(),
    chatId: normalizeBareTarget(record.chatId),
    cardChatId: record.cardChatId ? normalizeBareTarget(record.cardChatId) || undefined : undefined,
    threadId: record.threadId?.trim() || undefined,
    replyToMessageId: record.replyToMessageId?.trim() || undefined,
    sessionId: cleanSessionId(record.sessionId),
    updatedAt: record.updatedAt || now,
  };
  const filePath = resolveTrackerStorePath();
  if (!filePath) {
    for (const [k, item] of memoryRecords.entries()) {
      if (
        item.sessionKey === normalized.sessionKey ||
        (item.accountId === normalized.accountId &&
          item.chatId === normalized.chatId &&
          (item.threadId ?? '') === (normalized.threadId ?? ''))
      ) {
        memoryRecords.delete(k);
      }
    }
    memoryRecords.set(scopeMemoryKey(normalized), normalized);
    return;
  }

  const existing = loadRecords(now).filter(
    (item) =>
      !(
        item.sessionKey === normalized.sessionKey ||
        (item.accountId === normalized.accountId &&
          item.chatId === normalized.chatId &&
          (item.threadId ?? '') === (normalized.threadId ?? ''))
      ),
  );
  existing.push(normalized);
  writeRecords(existing);
}

export function clearBackgroundTaskCard(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
}): void {
  const sk = normalizeKey(params.sessionKey);
  const acc = (params.accountId ?? '').trim();
  const chat = normalizeBareTarget(params.chatId);
  const thread = params.threadId?.trim() || '';

  if (sk) {
    const pendingTimer = idleFinalizeTimers.get(sk);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      idleFinalizeTimers.delete(sk);
    }
  }

  const filePath = resolveTrackerStorePath();
  if (!filePath) {
    for (const [k, item] of memoryRecords.entries()) {
      if (
        (sk && item.sessionKey === sk) ||
        (chat && matchesTrackerTargetChat(item, chat, false) && (!acc || item.accountId === acc) && (item.threadId ?? '') === thread)
      ) {
        memoryRecords.delete(k);
      }
    }
    return;
  }

  const records = loadRecords(Date.now());
  if (records.length === 0) return;
  const kept = records.filter((item) => {
    if (sk && item.sessionKey === sk) return false;
    if (chat && matchesTrackerTargetChat(item, chat, false) && (!acc || item.accountId === acc) && (item.threadId ?? '') === thread) {
      return false;
    }
    return true;
  });
  if (kept.length !== records.length) {
    writeRecords(kept);
  }
}

export function findBackgroundTaskCard(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
}): BackgroundTaskCardRecord | undefined {
  return findActiveRecord(params);
}

// ---------------------------------------------------------------------------
// CardKit v2 builder
// ---------------------------------------------------------------------------

const ATTENTION_LEADING_RE =
  /^(?:⚠️|❌|🚨)\s*(?:Agent failed|Model\b|Error\b|Failed\b|Timeout\b|Timed out\b|执行失败|任务失败|后台任务失败|任务异常|运行异常|超时)/iu;

export function resolveBackgroundTaskStatus(params: {
  text: string;
  replyKind?: string;
  hasContinuation: boolean;
}): BackgroundTaskCardStatus {
  if (params.replyKind === 'block' || params.hasContinuation) {
    return 'running';
  }
  if (ATTENTION_LEADING_RE.test(params.text.trim())) {
    return 'attention';
  }
  return 'completed';
}

function formatClockTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: process.env.TZ?.trim() || 'Asia/Shanghai',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 19);
  }
}

function formatElapsed(ms: number): string {
  const clamped = Math.max(0, ms);
  const seconds = clamped / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function truncateHistoryEntry(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_HISTORY_STAGE_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_HISTORY_STAGE_CHARS - 1)}…`;
}

export function buildBackgroundTaskCard(params: {
  status: BackgroundTaskCardStatus;
  entries: BackgroundTaskStageEntry[];
  createdAt: number;
  updatedAt: number;
  sessionId?: string;
  footer?: FeishuFooterConfig;
  footerMetrics?: BackgroundRunFooterMetrics;
  elapsedMs?: number;
  feedback?: BackgroundTaskCardFeedbackOptions;
}): Record<string, unknown> {
  const { status, entries, createdAt, updatedAt } = params;
  const stageCount = Math.max(1, entries.length);
  const latestEntry = entries[entries.length - 1] ?? { text: '', recordedAt: updatedAt };
  const earlierEntries = entries.length > 1 ? entries.slice(0, -1) : [];

  // Sanitize latest stage first so it retains priority for Feishu's 3-table card limit.
  const rawSegments = [latestEntry.text, ...earlierEntries.map((e) => truncateHistoryEntry(e.text))];
  const sanitizedSegments = sanitizeTextSegmentsForCard(rawSegments);
  const safeLatest = sanitizedSegments[0] || latestEntry.text;
  const safeEarlier = earlierEntries.map((e, idx) => ({
    recordedAt: e.recordedAt,
    text: sanitizedSegments[idx + 1] || truncateHistoryEntry(e.text),
  }));

  const headerSpec =
    status === 'running'
      ? {
          template: 'blue',
          iconToken: 'list-check_outlined',
          zhTitle: '后台任务追踪 · 进行中',
          enTitle: 'Background Task · Running',
          zhSubtitle: `第 ${stageCount} 阶段 · 后台执行中，完成后将自动更新此卡片`,
          enSubtitle: `Stage ${stageCount} · Running in background, auto-updating`,
          zhFooterPrefix: '后台任务进行中',
          enFooterPrefix: 'Background task running',
          summaryPrefix: '[进行中] ',
        }
      : status === 'attention'
        ? {
            template: 'orange',
            iconToken: 'warning_filled',
            zhTitle: '后台任务追踪 · 需关注',
            enTitle: 'Background Task · Attention Needed',
            zhSubtitle: `共 ${stageCount} 个阶段 · 存在异常或需人工确认`,
            enSubtitle: `${stageCount} stage(s) · Requires attention`,
            zhFooterPrefix: '后台任务需关注',
            enFooterPrefix: 'Background task needs attention',
            summaryPrefix: '[需关注] ',
          }
        : {
            template: 'green',
            iconToken: 'yes_filled',
            zhTitle: '后台任务追踪 · 已完成',
            enTitle: 'Background Task · Completed',
            zhSubtitle: `共 ${stageCount} 个阶段 · 全部结果已同步`,
            enSubtitle: `${stageCount} stage(s) · All results synced`,
            zhFooterPrefix: '后台任务已完成',
            enFooterPrefix: 'Background task completed',
            summaryPrefix: '[已完成] ',
          };

  const elements: Record<string, unknown>[] = [];

  if (safeEarlier.length > 0) {
    const historyBody = safeEarlier
      .map((item, idx) => `**阶段 ${idx + 1} · ${formatClockTime(item.recordedAt)}**\n${optimizeMarkdownStyle(item.text, 2)}`)
      .join('\n\n---\n\n');
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: {
          tag: 'plain_text',
          content: `📋 Previous Updates (${safeEarlier.length})`,
          i18n_content: {
            zh_cn: `📋 历史阶段记录（${safeEarlier.length} 步）`,
            en_us: `📋 Previous Updates (${safeEarlier.length})`,
          },
          text_color: 'grey',
          text_size: 'notation',
        },
        vertical_align: 'center',
        icon: {
          tag: 'standard_icon',
          token: 'down-small-ccm_outlined',
          color: 'grey',
          size: '16px 16px',
        },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' },
      vertical_spacing: '6px',
      padding: '8px 8px 8px 8px',
      elements: [
        {
          tag: 'markdown',
          content: historyBody,
          text_size: 'notation',
        },
      ],
    });
  }

  const contentElements = buildMarkdownAndChartElements(safeLatest, {
    disableCharts: false,
    optimizeMarkdown: (s) => optimizeMarkdownStyle(s, 2),
  });
  elements.push(...(contentElements as unknown as Record<string, unknown>[]));

  const isTerminal = status !== 'running';
  const sid = cleanSessionId(params.sessionId ?? params.footerMetrics?.sessionId);
  const hasConfiguredFooter = Boolean(params.footer && Object.values(params.footer).some(Boolean));

  const zhFooterLines: string[] = [];
  const enFooterLines: string[] = [];

  if (isTerminal && hasConfiguredFooter) {
    const effectiveMetrics: BackgroundRunFooterMetrics | undefined =
      params.footerMetrics || sid
        ? { ...(params.footerMetrics ?? {}), ...(sid && !params.footerMetrics?.sessionId ? { sessionId: sid } : {}) }
        : undefined;
    const effectiveElapsedMs =
      typeof params.elapsedMs === 'number' && Number.isFinite(params.elapsedMs) && params.elapsedMs >= 0
        ? params.elapsedMs
        : updatedAt > createdAt
          ? updatedAt - createdAt
          : undefined;
    const fp = formatFooterRuntimeSegments({
      footer: params.footer,
      metrics: effectiveMetrics,
      elapsedMs: effectiveElapsedMs,
      isError: false,
    });
    const primaryZh = [...fp.primaryZh];
    const primaryEn = [...fp.primaryEn];
    if (params.footer?.status && primaryZh.length > 0) {
      primaryZh[0] = headerSpec.zhFooterPrefix;
      primaryEn[0] = headerSpec.enFooterPrefix;
      if (stageCount > 1) {
        primaryZh.splice(1, 0, `共 ${stageCount} 阶段`);
        primaryEn.splice(1, 0, `${stageCount} stages`);
      }
    } else if (stageCount > 1) {
      primaryZh.unshift(`共 ${stageCount} 阶段`);
      primaryEn.unshift(`${stageCount} stages`);
    }
    if (primaryZh.length > 0) {
      zhFooterLines.push(primaryZh.join(' · '));
      enFooterLines.push(primaryEn.join(' · '));
    }
    if (fp.detailZh.length > 0) {
      zhFooterLines.push(fp.detailZh.join(' · '));
      enFooterLines.push(fp.detailEn.join(' · '));
    }
    if (fp.sessionZh) {
      zhFooterLines.push(fp.sessionZh);
      enFooterLines.push(fp.sessionEn);
    }
  } else {
    const updateClock = formatClockTime(updatedAt);
    const elapsedMs =
      typeof params.elapsedMs === 'number' && Number.isFinite(params.elapsedMs) && params.elapsedMs >= 0
        ? params.elapsedMs
        : Math.max(0, updatedAt - createdAt);
    const elapsedPartZh = elapsedMs >= 1000 ? ` · 耗时 ${formatElapsed(elapsedMs)}` : '';
    const elapsedPartEn = elapsedMs >= 1000 ? ` · Elapsed ${formatElapsed(elapsedMs)}` : '';
    zhFooterLines.push(`${headerSpec.zhFooterPrefix} · 更新于 ${updateClock} · 共 ${stageCount} 阶段${elapsedPartZh}`);
    enFooterLines.push(
      `${headerSpec.enFooterPrefix} · Updated ${updateClock} · ${stageCount} stage${stageCount === 1 ? '' : 's'}${elapsedPartEn}`,
    );
    if (sid) {
      // Plain text (no inline-code backticks) so Feishu CardKit 2.0 chat search matches the session UUID.
      zhFooterLines.push(`会话 ID：${sid}`);
      enFooterLines.push(`Session ID: ${sid}`);
    }
  }

  if (zhFooterLines.length > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: enFooterLines.join('\n'),
      i18n_content: {
        zh_cn: zhFooterLines.join('\n'),
        en_us: enFooterLines.join('\n'),
      },
      text_size: 'notation',
    });
  }

  const terminalFeedback = isTerminal && params.feedback?.turnId ? params.feedback : undefined;
  if (terminalFeedback) {
    elements.push(
      ...(buildFeedbackElements(
        terminalFeedback.turnId,
        terminalFeedback.selected,
        terminalFeedback.portal,
      ) as Record<string, unknown>[]),
    );
  }

  const plainSummary = stripVChartFencesForSummary(safeLatest)
    .replace(/[*_`#>[\]()~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const summaryContent = `${headerSpec.summaryPrefix}${plainSummary || headerSpec.zhTitle}`.slice(0, 120);

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
      locales: ['zh_cn', 'en_us'],
      summary: { content: summaryContent },
      ...(terminalFeedback?.portal?.enabled ? { enable_forward_interaction: true } : {}),
    },
    header: {
      title: {
        tag: 'plain_text',
        content: headerSpec.enTitle,
        i18n_content: {
          zh_cn: headerSpec.zhTitle,
          en_us: headerSpec.enTitle,
        },
      },
      subtitle: {
        tag: 'plain_text',
        content: headerSpec.enSubtitle,
        i18n_content: {
          zh_cn: headerSpec.zhSubtitle,
          en_us: headerSpec.enSubtitle,
        },
      },
      template: headerSpec.template,
      padding: '12px 12px 12px 12px',
      icon: {
        tag: 'standard_icon',
        token: headerSpec.iconToken,
      },
    },
    body: { elements },
  };
}

// ---------------------------------------------------------------------------
// Per-scope serialized delivery & idle finalization
// ---------------------------------------------------------------------------

async function runSerialized<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const prev = inFlightQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  inFlightQueues.set(queueKey, next);
  try {
    return await next;
  } finally {
    if (inFlightQueues.get(queueKey) === next) {
      inFlightQueues.delete(queueKey);
    }
  }
}

function appendStageEntry(
  existing: BackgroundTaskStageEntry[],
  text: string,
  now: number,
): BackgroundTaskStageEntry[] {
  const trimmed = text.trim();
  const prev = existing[existing.length - 1];
  if (prev && prev.text.trim() === trimmed) {
    return existing.slice();
  }
  const merged = [...existing, { text: trimmed, recordedAt: now }];
  if (merged.length <= MAX_STAGES_PER_CARD) return merged;
  return [merged[0], ...merged.slice(-(MAX_STAGES_PER_CARD - 1))];
}

function isFailClosedThreadIsolationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Refusing to broadcast thread-scoped Feishu message/i.test(msg);
}

export interface DeliverBackgroundTaskCardParams {
  cfg: ClawdbotConfig;
  to: string;
  text: string;
  accountId?: string;
  replyToMessageId?: string;
  replyInThread: boolean;
  threadId?: string;
  sessionKey: string;
  sessionId?: string;
  runId?: string;
  replyKind?: string;
}

/**
 * Deliver a background session-event update through a single live-updating
 * CardKit v2 tracking card (Mode A).
 *
 * Returns `FeishuSendResult` on success, or `undefined` if CardKit creation
 * failed transiently so the caller can fall back safely to `sendTextLark`.
 * Fail-closed thread isolation errors are always re-thrown.
 */
export async function deliverBackgroundTaskCard(
  params: DeliverBackgroundTaskCardParams,
): Promise<FeishuSendResult | undefined> {
  const trimmedText = params.text.trim();
  const bareChatId = normalizeBareTarget(params.to);
  const sk = normalizeKey(params.sessionKey);
  if (!trimmedText || !bareChatId || !sk) return undefined;

  const accountKey = (params.accountId ?? '').trim();
  accountCfgCache.set(accountKey, params.cfg);

  // Cancel any pending idle-finalize timer since a fresh update just arrived.
  const pendingTimer = idleFinalizeTimers.get(sk);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    idleFinalizeTimers.delete(sk);
  }

  const queueKey = scopeMemoryKey({
    sessionKey: sk,
    accountId: accountKey,
    chatId: bareChatId,
    threadId: params.threadId,
  });

  return runSerialized(queueKey, async () => {
    const now = Date.now();
    const hasContinuation = hasRunBackgroundContinuation({ sessionKey: sk, runId: params.runId });
    const status = resolveBackgroundTaskStatus({
      text: trimmedText,
      replyKind: params.replyKind,
      hasContinuation,
    });
    const existing = findActiveRecord({
      sessionKey: sk,
      accountId: accountKey,
      chatId: bareChatId,
      threadId: params.threadId,
    });
    const effectiveSessionId =
      cleanSessionId(params.sessionId) ?? existing?.sessionId ?? resolveSessionIdForKey(sk);
    if (effectiveSessionId) {
      recordSessionKeyIdentity(sk, effectiveSessionId);
    }

    const isTerminal = status !== 'running';
    const account = getLarkAccount(params.cfg, params.accountId ?? existing?.accountId);
    const resolvedFooter = resolveFooterConfig(account.config?.footer);
    const feedbackInfo = resolveBackgroundFeedbackConfig(params.cfg, params.accountId ?? existing?.accountId);
    const runStartedAt = resolveRunStartedAt({ sessionKey: sk, runId: params.runId });
    const runElapsedMs =
      runStartedAt !== undefined && runStartedAt <= now ? Math.max(0, now - runStartedAt) : undefined;
    const footerMetrics = isTerminal
      ? await resolveBackgroundFooterMetrics({
          cfg: params.cfg,
          sessionKey: sk,
          runId: params.runId,
          sessionId: effectiveSessionId,
          resolvedFooter,
        })
      : undefined;
    const resolvedSessionId = cleanSessionId(footerMetrics?.sessionId) ?? effectiveSessionId;
    if (resolvedSessionId) {
      recordSessionKeyIdentity(sk, resolvedSessionId);
    }

    // Path 1: Update existing active tracker card in place
    if (existing) {
      const prevEntry = existing.entries[existing.entries.length - 1];
      if (prevEntry && prevEntry.text.trim() === trimmedText && existing.status === status) {
        log.debug(
          `skipping duplicate background task tracker update (cardId=${existing.cardId}, status=${status})`,
        );
        return { messageId: existing.cardMessageId ?? existing.cardId, chatId: existing.chatId };
      }
      const nextEntries = appendStageEntry(existing.entries, trimmedText, now);
      const nextSeq = (Number.isSafeInteger(existing.sequence) ? existing.sequence : 1) + 1;
      const chainElapsedMs = Math.max(0, now - existing.createdAt);
      const path1ElapsedMs =
        runElapsedMs !== undefined ? Math.max(chainElapsedMs, runElapsedMs) : chainElapsedMs;

      let path1Feedback: BackgroundTaskCardFeedbackOptions | undefined;
      if (isTerminal && feedbackInfo.enabled && existing.cardMessageId) {
        const turnId = crypto.randomUUID();
        const persisted = persistBackgroundTaskFeedbackTurn({
          cfg: params.cfg,
          accountId: feedbackInfo.accountId,
          feedbackConfig: feedbackInfo.config,
          turnId,
          sessionKey: existing.sessionKey,
          sessionId: resolvedSessionId,
          runId: params.runId?.trim() || existing.lastRunId,
          chatId: existing.cardChatId || existing.chatId,
          threadId: existing.threadId,
          replyToMessageId: existing.replyToMessageId ?? params.replyToMessageId,
          answerMessageId: existing.cardMessageId,
          answerText: trimmedText,
          cardSequence: nextSeq,
          startedAtMs: Math.min(existing.createdAt, runStartedAt ?? existing.createdAt),
          completedAtMs: now,
        });
        if (persisted) {
          path1Feedback = { turnId, portal: feedbackInfo.config.portal };
        }
      }

      const card = buildBackgroundTaskCard({
        status,
        entries: nextEntries,
        createdAt: existing.createdAt,
        updatedAt: now,
        sessionId: resolvedSessionId,
        footer: isTerminal ? resolvedFooter : undefined,
        footerMetrics,
        elapsedMs: path1ElapsedMs,
        feedback: path1Feedback,
      });

      try {
        await updateCardKitCard({
          cfg: params.cfg,
          cardId: existing.cardId,
          card,
          sequence: nextSeq,
          accountId: params.accountId ?? existing.accountId,
        });

        if (status === 'running') {
          saveActiveRecord({
            ...existing,
            sequence: nextSeq,
            sessionId: resolvedSessionId,
            status,
            lastRunId: params.runId?.trim() || existing.lastRunId,
            updatedAt: now,
            entries: nextEntries,
          });
        } else {
          clearBackgroundTaskCard({
            sessionKey: existing.sessionKey,
            accountId: existing.accountId,
            chatId: existing.chatId,
            threadId: existing.threadId,
          });
        }

        log.info(
          `updated background task tracker card in place (cardId=${existing.cardId}, seq=${nextSeq}, status=${status}, stages=${nextEntries.length}, chat=${existing.chatId}, thread=${existing.threadId ?? '-'})`,
        );
        return { messageId: existing.cardMessageId ?? existing.cardId, chatId: existing.cardId ? existing.cardChatId ?? existing.chatId : existing.chatId };
      } catch (err) {
        log.warn(
          `failed to update background task tracker card in place (cardId=${existing.cardId}, seq=${nextSeq}); recreating fresh tracker card: ${String(err)}`,
        );
        clearBackgroundTaskCard({
          sessionKey: existing.sessionKey,
          accountId: existing.accountId,
          chatId: existing.chatId,
          threadId: existing.threadId,
        });
      }
    }

    // Path 2: Create a fresh CardKit v2 tracker card and deliver strictly within scope/thread
    const entries: BackgroundTaskStageEntry[] = [{ text: trimmedText, recordedAt: now }];
    let path2FeedbackTurnId: string | undefined;
    if (
      isTerminal &&
      feedbackInfo.enabled &&
      canOpenBackgroundFeedbackStore({
        cfg: params.cfg,
        accountId: feedbackInfo.accountId,
        feedbackConfig: feedbackInfo.config,
      })
    ) {
      path2FeedbackTurnId = crypto.randomUUID();
    }
    const card = buildBackgroundTaskCard({
      status,
      entries,
      createdAt: now,
      updatedAt: now,
      sessionId: resolvedSessionId,
      footer: isTerminal ? resolvedFooter : undefined,
      footerMetrics,
      elapsedMs: runElapsedMs,
      feedback: path2FeedbackTurnId
        ? { turnId: path2FeedbackTurnId, portal: feedbackInfo.config.portal }
        : undefined,
    });

    try {
      const cardId = await createCardEntity({
        cfg: params.cfg,
        card,
        accountId: params.accountId,
      });
      if (!cardId) {
        log.warn(`createCardEntity returned empty cardId for background task tracker (chat=${bareChatId})`);
        return undefined;
      }

      const sendResult = await sendCardByCardIdLark({
        cfg: params.cfg,
        to: params.to,
        cardId,
        replyToMessageId: params.replyToMessageId,
        replyInThread: params.replyInThread,
        threadId: params.threadId,
        accountId: params.accountId,
      });

      if (status === 'running') {
        saveActiveRecord({
          sessionKey: sk,
          accountId: accountKey,
          chatId: bareChatId,
          cardChatId: sendResult.chatId || undefined,
          threadId: params.threadId?.trim() || undefined,
          replyToMessageId: params.replyToMessageId?.trim() || undefined,
          replyInThread: params.replyInThread,
          cardId,
          cardMessageId: sendResult.messageId || undefined,
          sequence: 1,
          sessionId: resolvedSessionId,
          status,
          lastRunId: params.runId?.trim() || undefined,
          createdAt: now,
          updatedAt: now,
          entries,
        });
      } else if (path2FeedbackTurnId && sendResult.messageId) {
        persistBackgroundTaskFeedbackTurn({
          cfg: params.cfg,
          accountId: feedbackInfo.accountId,
          feedbackConfig: feedbackInfo.config,
          turnId: path2FeedbackTurnId,
          sessionKey: sk,
          sessionId: resolvedSessionId,
          runId: params.runId?.trim() || undefined,
          chatId: sendResult.chatId || bareChatId,
          threadId: params.threadId?.trim() || undefined,
          replyToMessageId: params.replyToMessageId?.trim() || undefined,
          answerMessageId: sendResult.messageId,
          answerText: trimmedText,
          cardSequence: 1,
          startedAtMs: runStartedAt ?? now,
          completedAtMs: now,
        });
      }

      log.info(
        `created background task tracker card (cardId=${cardId}, messageId=${sendResult.messageId}, status=${status}, chat=${bareChatId}, thread=${params.threadId ?? '-'})`,
      );
      return sendResult;
    } catch (err) {
      if (isFailClosedThreadIsolationError(err)) {
        throw err;
      }
      log.warn(
        `failed to create/send background task tracker card (chat=${bareChatId}, thread=${params.threadId ?? '-'}); falling back to sendTextLark: ${String(err)}`,
      );
      return undefined;
    }
  });
}

/**
 * When a background run ends cleanly (`agent_end` with `success=true`) after
 * having posted a `running` progress update, wait briefly (3s) in case the
 * final payload is still in flight; if none arrives and no continuation was
 * spawned, flip the tracker card in place from `running` to `completed`.
 */
export function scheduleBackgroundTaskCardIdleFinalize(params: {
  sessionKey?: string | null;
  runId?: string | null;
}): void {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return;
  const runId = params.runId?.trim() || undefined;
  if (hasRunBackgroundContinuation({ sessionKey: sk, runId })) return;

  const existing = findActiveRecord({ sessionKey: sk });
  if (!existing || existing.status !== 'running') return;
  if (runId && existing.lastRunId && existing.lastRunId !== runId) return;

  const cfg = accountCfgCache.get(existing.accountId);
  if (!cfg) return;

  const prevTimer = idleFinalizeTimers.get(sk);
  if (prevTimer) clearTimeout(prevTimer);

  const delayMs = idleFinalizeDelayMsOverride ?? IDLE_FINALIZE_DELAY_MS;
  const timer = setTimeout(() => {
    idleFinalizeTimers.delete(sk);
    const queueKey = scopeMemoryKey({
      sessionKey: sk,
      accountId: existing.accountId,
      chatId: existing.chatId,
      threadId: existing.threadId,
    });
    void runSerialized(queueKey, async () => {
      if (hasRunBackgroundContinuation({ sessionKey: sk, runId })) return;
      const latest = findActiveRecord({
        sessionKey: sk,
        accountId: existing.accountId,
        chatId: existing.chatId,
        threadId: existing.threadId,
      });
      if (!latest || latest.status !== 'running' || latest.cardId !== existing.cardId) return;
      if (runId && latest.lastRunId && latest.lastRunId !== runId) return;

      const latestCfg = accountCfgCache.get(latest.accountId);
      if (!latestCfg) return;

      const now = Date.now();
      const nextSeq = (Number.isSafeInteger(latest.sequence) ? latest.sequence : 1) + 1;
      const effectiveAccountId = latest.accountId || undefined;
      const account = getLarkAccount(latestCfg, effectiveAccountId);
      const resolvedFooter = resolveFooterConfig(account.config?.footer);
      const feedbackInfo = resolveBackgroundFeedbackConfig(latestCfg, effectiveAccountId);
      const runStartedAt = resolveRunStartedAt({ sessionKey: sk, runId: runId ?? latest.lastRunId });
      const runElapsedMs =
        runStartedAt !== undefined && runStartedAt <= now ? Math.max(0, now - runStartedAt) : undefined;
      const baseSessionId = latest.sessionId ?? resolveSessionIdForKey(sk);
      const footerMetrics = await resolveBackgroundFooterMetrics({
        cfg: latestCfg,
        sessionKey: sk,
        runId: runId ?? latest.lastRunId,
        sessionId: baseSessionId,
        resolvedFooter,
      });
      const resolvedSessionId = cleanSessionId(footerMetrics?.sessionId) ?? baseSessionId;
      const chainElapsedMs = Math.max(0, now - latest.createdAt);
      const idleElapsedMs = runElapsedMs !== undefined ? Math.max(chainElapsedMs, runElapsedMs) : chainElapsedMs;
      const latestText = latest.entries[latest.entries.length - 1]?.text ?? '';

      let idleFeedback: BackgroundTaskCardFeedbackOptions | undefined;
      if (feedbackInfo.enabled && latest.cardMessageId) {
        const turnId = crypto.randomUUID();
        const persisted = persistBackgroundTaskFeedbackTurn({
          cfg: latestCfg,
          accountId: feedbackInfo.accountId,
          feedbackConfig: feedbackInfo.config,
          turnId,
          sessionKey: latest.sessionKey,
          sessionId: resolvedSessionId,
          runId: runId ?? latest.lastRunId,
          chatId: latest.cardChatId || latest.chatId,
          threadId: latest.threadId,
          replyToMessageId: latest.replyToMessageId,
          answerMessageId: latest.cardMessageId,
          answerText: latestText,
          cardSequence: nextSeq,
          startedAtMs: Math.min(latest.createdAt, runStartedAt ?? latest.createdAt),
          completedAtMs: now,
        });
        if (persisted) {
          idleFeedback = { turnId, portal: feedbackInfo.config.portal };
        }
      }

      const card = buildBackgroundTaskCard({
        status: 'completed',
        entries: latest.entries,
        createdAt: latest.createdAt,
        updatedAt: now,
        sessionId: resolvedSessionId,
        footer: resolvedFooter,
        footerMetrics,
        elapsedMs: idleElapsedMs,
        feedback: idleFeedback,
      });
      try {
        await updateCardKitCard({
          cfg: latestCfg,
          cardId: latest.cardId,
          card,
          sequence: nextSeq,
          accountId: effectiveAccountId,
        });
        clearBackgroundTaskCard({
          sessionKey: latest.sessionKey,
          accountId: latest.accountId,
          chatId: latest.chatId,
          threadId: latest.threadId,
        });
        log.info(
          `auto-finalized idle background task tracker card to completed (cardId=${latest.cardId}, seq=${nextSeq}, session=${sk})`,
        );
      } catch (err) {
        log.warn(`failed to auto-finalize idle background task tracker card (cardId=${latest.cardId}): ${String(err)}`);
      }
    });
  }, delayMs);
  timer.unref?.();
  idleFinalizeTimers.set(sk, timer);
}

function resolveAccountIdForBackgroundYield(params: {
  scopeAccountId?: string;
  ctxAccountId?: string;
  agentId?: string;
  sessionKey: string;
  cfg?: ClawdbotConfig | null;
}): string | undefined {
  const direct = params.scopeAccountId?.trim() || params.ctxAccountId?.trim();
  if (direct) return direct;
  const accountsMap = (params.cfg as { channels?: { feishu?: { accounts?: Record<string, unknown> } } } | null | undefined)
    ?.channels?.feishu?.accounts;
  const agentId = params.agentId?.trim();
  if (agentId && accountsMap && typeof accountsMap === 'object' && Object.prototype.hasOwnProperty.call(accountsMap, agentId)) {
    return agentId;
  }
  const existing = findActiveRecord({ sessionKey: params.sessionKey });
  if (existing?.accountId) return existing.accountId;
  return undefined;
}

/**
 * In OpenClaw 2026.11, `sessions_yield({ acknowledgment })` executed inside a
 * background `subagent_settle` wake does not emit an outbound message through
 * the channel adapter. When no live streaming card controller owns the run,
 * forward the yield acknowledgment directly into the Mode A tracker card so
 * multi-stage async chains stream live in-place progress updates to Feishu.
 */
export async function maybeDeliverBackgroundYieldAcknowledgment(params: {
  event: {
    toolName?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
    runId?: string;
  };
  ctx?: {
    sessionKey?: string;
    runId?: string;
    sessionId?: string;
    accountId?: string;
    agentId?: string;
  };
  cfg?: ClawdbotConfig | null;
  hasActiveController: boolean;
}): Promise<FeishuSendResult | undefined> {
  if (params.hasActiveController) return undefined;
  if (params.event?.error) return undefined;
  const effectiveTool = resolveEffectiveToolName(params.event?.toolName, params.event?.params, params.event?.result);
  if (effectiveTool !== 'sessions_yield') return undefined;

  const sessionKey = params.ctx?.sessionKey?.trim();
  if (!sessionKey) return undefined;
  const scope = parseFeishuSessionScope(sessionKey);
  if (!scope) return undefined;

  const acknowledgment = extractYieldAcknowledgment(params.event);
  if (!acknowledgment || SILENT_ACK_RE.test(acknowledgment) || INTERNAL_YIELD_WARNING_RE.test(acknowledgment)) {
    return undefined;
  }

  const accountId = resolveAccountIdForBackgroundYield({
    scopeAccountId: scope.accountId,
    ctxAccountId: params.ctx?.accountId,
    agentId: params.ctx?.agentId,
    sessionKey,
    cfg: params.cfg,
  });
  const effectiveCfg = params.cfg ?? accountCfgCache.get((accountId ?? '').trim());
  if (!effectiveCfg) {
    log.debug(`background yield ack skipped: no config available (session=${sessionKey})`);
    return undefined;
  }

  const to = scope.kind === 'direct' ? `user:${scope.targetId}` : `chat:${scope.targetId}`;
  const replyToMessageId =
    scope.threadId && isValidFeishuMessageId(scope.threadId) ? scope.threadId : undefined;
  const runId = params.event?.runId ?? params.ctx?.runId;
  const sessionId = params.ctx?.sessionId ?? resolveSessionIdForKey(sessionKey);

  return deliverBackgroundTaskCard({
    cfg: effectiveCfg,
    to,
    text: acknowledgment,
    accountId,
    replyToMessageId,
    replyInThread: Boolean(scope.threadId),
    threadId: scope.threadId,
    sessionKey,
    sessionId,
    runId,
    replyKind: 'progress',
  });
}
