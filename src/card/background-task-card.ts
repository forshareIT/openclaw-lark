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

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ClawdbotConfig } from '../core/sdk-compat';
import { larkLogger } from '../core/lark-logger';
import {
  isValidFeishuMessageId,
  parseFeishuSessionScope,
  stripFeishuTargetPrefix,
} from '../core/feishu-message-id';
import type { FeishuSendResult } from '../messaging/types';
import { sendCardByCardIdLark } from '../messaging/outbound/deliver';
import { createCardEntity, updateCardKitCard } from './cardkit';
import { sanitizeTextSegmentsForCard } from './card-error';
import { buildMarkdownAndChartElements, stripVChartFencesForSummary } from './chart-elements';
import { optimizeMarkdownStyle } from './markdown-style';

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

interface SessionIdentityEntry {
  sessionId: string;
  updatedAt: number;
}

interface RunContinuationState {
  runId?: string;
  yielded: boolean;
  spawnedSubagent: boolean;
  bgExecRequested: boolean;
  pendingBgSessions: Set<string>;
  updatedAt: number;
}

const sessionIdentities = new Map<string, SessionIdentityEntry>();
const runContinuations = new Map<string, RunContinuationState>();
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

function getOrCreateRunContinuationState(sessionKey: string, runId?: string | null): RunContinuationState {
  const now = Date.now();
  const existing = runContinuations.get(sessionKey);
  const cleanRunId = runId?.trim() || undefined;
  if (existing && now - existing.updatedAt <= RUN_CONTINUATION_TTL_MS) {
    if (cleanRunId && existing.runId && existing.runId !== cleanRunId) {
      const fresh: RunContinuationState = {
        runId: cleanRunId,
        yielded: false,
        spawnedSubagent: false,
        bgExecRequested: false,
        pendingBgSessions: new Set<string>(),
        updatedAt: now,
      };
      runContinuations.set(sessionKey, fresh);
      return fresh;
    }
    if (cleanRunId && !existing.runId) {
      existing.runId = cleanRunId;
    }
    existing.updatedAt = now;
    return existing;
  }
  const created: RunContinuationState = {
    runId: cleanRunId,
    yielded: false,
    spawnedSubagent: false,
    bgExecRequested: false,
    pendingBgSessions: new Set<string>(),
    updatedAt: now,
  };
  runContinuations.set(sessionKey, created);
  return created;
}

export function noteRunStarted(params: {
  sessionKey?: string | null;
  runId?: string | null;
  sessionId?: string | null;
}): void {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return;
  if (params.sessionId) {
    recordSessionKeyIdentity(sk, params.sessionId);
  }
  const cleanRunId = params.runId?.trim() || undefined;
  if (cleanRunId) {
    getOrCreateRunContinuationState(sk, cleanRunId);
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
const PROCESS_TERMINAL_RE = /Process exited|killed|terminated|not found|no such session|completed|exited with code/i;
const SILENT_ACK_RE = /^(?:NO_REPLY|HEARTBEAT_OK)$/i;
const INTERNAL_YIELD_WARNING_RE = /^⚠️?\s*Turn yielded without a continuation source\b/i;

function normalizeActionToolId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/^openclaw:core:/, '');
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

function extractYieldAcknowledgment(event: {
  params?: Record<string, unknown>;
  result?: unknown;
}): string | undefined {
  if (typeof event?.params?.acknowledgment === 'string' && event.params.acknowledgment.trim()) {
    return event.params.acknowledgment.trim();
  }
  const details = extractResultDetails(event?.result);
  if (typeof details?.acknowledgment === 'string' && details.acknowledgment.trim()) {
    return details.acknowledgment.trim();
  }
  const text = extractResultText(event?.result).trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed?.acknowledgment === 'string' && parsed.acknowledgment.trim()) {
        return parsed.acknowledgment.trim();
      }
    } catch {
      // ignore non-JSON tool result text
    }
  }
  return undefined;
}

export function observeBackgroundContinuationToolStart(
  event: { toolName?: string; params?: Record<string, unknown>; runId?: string },
  ctx?: { sessionKey?: string; runId?: string; sessionId?: string },
): void {
  const sk = normalizeKey(ctx?.sessionKey);
  if (!sk) return;
  if (ctx?.sessionId) recordSessionKeyIdentity(sk, ctx.sessionId);
  const toolName = resolveEffectiveToolName(event?.toolName, event?.params);
  if (!toolName) return;
  const state = getOrCreateRunContinuationState(sk, event?.runId ?? ctx?.runId);

  if (toolName === 'sessions_yield') {
    state.yielded = true;
  } else if (toolName === 'sessions_spawn') {
    state.spawnedSubagent = true;
  } else if ((toolName === 'exec' || toolName === 'bash') && event?.params?.background === true) {
    state.bgExecRequested = true;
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
  const state = getOrCreateRunContinuationState(sk, event?.runId ?? ctx?.runId);

  if (toolName === 'sessions_yield' && !event.error) {
    state.yielded = true;
    return;
  }
  if (toolName === 'sessions_spawn' && !event.error) {
    state.spawnedSubagent = true;
    return;
  }

  if (toolName === 'exec' || toolName === 'bash') {
    state.bgExecRequested = false;
    if (event.error) return;
    const details = extractResultDetails(event.result);
    const status = typeof details?.status === 'string' ? details.status.trim().toLowerCase() : '';
    const resultText = extractResultText(event.result);
    const runningMatch = STILL_RUNNING_EXEC_RE.exec(resultText);
    if (status === 'running' || runningMatch) {
      const bgSessionId =
        (typeof details?.sessionId === 'string' && details.sessionId.trim()) ||
        (runningMatch?.[1] && runningMatch[1].trim()) ||
        (typeof event.toolCallId === 'string' && event.toolCallId.trim()) ||
        'bg-exec';
      state.pendingBgSessions.add(bgSessionId);
    }
    return;
  }

  if (toolName === 'process') {
    const targetSessionId = typeof event?.params?.sessionId === 'string' ? event.params.sessionId.trim() : '';
    if (!targetSessionId) return;
    const action = typeof event?.params?.action === 'string' ? event.params.action.trim().toLowerCase() : '';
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

export function hasRunBackgroundContinuation(params: {
  sessionKey?: string | null;
  runId?: string | null;
}): boolean {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return false;
  const state = runContinuations.get(sk);
  if (!state) return false;
  if (Date.now() - state.updatedAt > RUN_CONTINUATION_TTL_MS) {
    runContinuations.delete(sk);
    return false;
  }
  const cleanRunId = params.runId?.trim() || undefined;
  if (cleanRunId && state.runId && state.runId !== cleanRunId) {
    return false;
  }
  return state.yielded || state.spawnedSubagent || state.bgExecRequested || state.pendingBgSessions.size > 0;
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
      if (rec.sessionKey === sk && (!chat || rec.chatId === chat) && (!acc || rec.accountId === acc)) {
        return rec;
      }
    }
  }
  if (chat) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec.chatId === chat && (!acc || rec.accountId === acc) && (rec.threadId ?? '') === thread) {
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
        (chat && item.chatId === chat && (!acc || item.accountId === acc) && (item.threadId ?? '') === thread)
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
    if (chat && item.chatId === chat && (!acc || item.accountId === acc) && (item.threadId ?? '') === thread) {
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

  elements.push({ tag: 'hr' });

  const updateClock = formatClockTime(updatedAt);
  const elapsedMs = Math.max(0, updatedAt - createdAt);
  const elapsedPartZh = elapsedMs >= 1000 ? ` · 耗时 ${formatElapsed(elapsedMs)}` : '';
  const elapsedPartEn = elapsedMs >= 1000 ? ` · Elapsed ${formatElapsed(elapsedMs)}` : '';
  const sid = cleanSessionId(params.sessionId);

  const zhFooterLines = [`${headerSpec.zhFooterPrefix} · 更新于 ${updateClock} · 共 ${stageCount} 阶段${elapsedPartZh}`];
  const enFooterLines = [
    `${headerSpec.enFooterPrefix} · Updated ${updateClock} · ${stageCount} stage${stageCount === 1 ? '' : 's'}${elapsedPartEn}`,
  ];
  if (sid) {
    zhFooterLines.push(`会话 ID：\`${sid}\``);
    enFooterLines.push(`Session ID: \`${sid}\``);
  }

  elements.push({
    tag: 'markdown',
    content: enFooterLines.join('\n'),
    i18n_content: {
      zh_cn: zhFooterLines.join('\n'),
      en_us: enFooterLines.join('\n'),
    },
    text_size: 'notation',
  });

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
      const card = buildBackgroundTaskCard({
        status,
        entries: nextEntries,
        createdAt: existing.createdAt,
        updatedAt: now,
        sessionId: effectiveSessionId,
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
            sessionId: effectiveSessionId,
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
        return { messageId: existing.cardMessageId ?? existing.cardId, chatId: existing.chatId };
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
    const card = buildBackgroundTaskCard({
      status,
      entries,
      createdAt: now,
      updatedAt: now,
      sessionId: effectiveSessionId,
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
          threadId: params.threadId?.trim() || undefined,
          replyToMessageId: params.replyToMessageId?.trim() || undefined,
          replyInThread: params.replyInThread,
          cardId,
          cardMessageId: sendResult.messageId || undefined,
          sequence: 1,
          sessionId: effectiveSessionId,
          status,
          lastRunId: params.runId?.trim() || undefined,
          createdAt: now,
          updatedAt: now,
          entries,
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
      const card = buildBackgroundTaskCard({
        status: 'completed',
        entries: latest.entries,
        createdAt: latest.createdAt,
        updatedAt: now,
        sessionId: latest.sessionId ?? resolveSessionIdForKey(sk),
      });
      try {
        await updateCardKitCard({
          cfg: latestCfg,
          cardId: latest.cardId,
          card,
          sequence: nextSeq,
          accountId: latest.accountId || undefined,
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
