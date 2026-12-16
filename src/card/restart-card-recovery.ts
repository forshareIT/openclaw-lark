import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ClawdbotConfig } from '../core/sdk-compat';
import { larkLogger } from '../core/lark-logger';
import { parseFeishuSessionScope, stripFeishuTargetPrefix } from '../core/feishu-message-id';
import { buildCardContent, toCardKit2 } from './builder';
import { updateCardKitCard } from './cardkit';
import { sanitizeTextSegmentsForCard } from './card-error';
import { optimizeMarkdownStyle } from './markdown-style';
import { updateCardFeishu } from '../messaging/outbound/send';
import { resolveBackgroundFooterMetrics } from './background-task-card';
import { resolveFooterConfig } from '../core/footer-config';
import { getLarkAccount } from '../core/accounts';

const log = larkLogger('card/restart-recovery');

const RECOVERY_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_RECOVERY_ENTRIES = 128;
const ROUTE_HINT_TTL_MS = 15 * 1000; // 15 seconds (bridging reply_payload_sending -> outbound)
const DEFAULT_PROGRESS_THROTTLE_MS = 4000;
const MAX_RECOVERY_TOOL_HISTORY = 12;

export const RESTART_INTERRUPTED_NOTICE =
  '⚠️ 服务正在重启更新，本次排查已中断并自动排队恢复，完成后将直接更新本卡片。';
export const RESTART_RESUMING_NOTICE =
  '🔄 服务已重启，正在自动恢复排查，完成后将直接更新本卡片。';

export interface RestartRecoveryFeedbackMetadata {
  turnId: string;
  accountId: string;
  agentId?: string;
  sessionKey: string;
  chatId: string;
  threadId?: string;
  sourceMessageId: string;
  requesterId?: string;
  chatType?: string;
  sourceText?: string;
  eligibleSkills?: string[];
  startedAt: number;
}

export interface RestartRecoveryCardRecord {
  sessionKey: string;
  accountId: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  replyInThread: boolean;
  cardId?: string;
  cardMessageId?: string;
  sequence: number;
  resolvedFooter?: Record<string, unknown>;
  sessionId?: string;
  createdAt: number;
  abortedAt: number;
  resumedAt?: number;
  resumedRunId?: string;
  preAbortText?: string;
  preAbortProgressText?: string;
  feedback?: RestartRecoveryFeedbackMetadata;
}

export interface OutboundSessionRouteHint {
  accountId: string;
  targetId: string;
  sessionKey?: string;
  threadId?: string;
  runId?: string;
  replyKind?: string;
  sessionId?: string;
  recordedAt: number;
}

interface RestartRecoveryRuntimeState {
  sessionKey: string;
  runId?: string;
  sessionId?: string;
  resumedAt: number;
  lastProgressPushAt: number;
  toolStartedCount: number;
  toolCompletedCount: number;
  activeTools: string[];
  recentSteps: string[];
}

let gatewayStopping = false;
let storePathOverride: string | null | undefined = undefined;
let progressThrottleMsOverride: number | undefined = undefined;
const routeHints = new Map<string, OutboundSessionRouteHint>();
const recoveryQueues = new Map<string, Promise<unknown>>();
const recoveryRuntimeBySession = new Map<string, RestartRecoveryRuntimeState>();

export function markGatewayStopping(): void {
  gatewayStopping = true;
}

export function isGatewayRestartStopping(): boolean {
  return gatewayStopping;
}

export function _resetRestartCardRecoveryForTesting(
  storePath?: string | null,
  options?: { progressThrottleMs?: number },
): void {
  gatewayStopping = false;
  storePathOverride = storePath;
  progressThrottleMsOverride = options?.progressThrottleMs;
  routeHints.clear();
  recoveryQueues.clear();
  recoveryRuntimeBySession.clear();
}

function resolveRecoveryStorePath(): string | null {
  if (storePathOverride !== undefined) return storePathOverride;
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || process.env.OPENCLAW_HOME?.trim();
  if (!stateDir) return null;
  return path.join(stateDir, 'openclaw-lark', 'restart-recovery-cards.json');
}

function normalizeKey(v: string | null | undefined): string {
  return (v ?? '').trim().toLowerCase();
}

function normalizeBareTarget(v: string | null | undefined): string {
  return stripFeishuTargetPrefix(v) ?? '';
}

/**
 * In Feishu DMs, inbound card creation records the P2P chat_id (`oc_...`),
 * whereas post-restart outbound delivery routes to the user's open_id (`ou_...`)
 * encoded in `sessionKey` (`...:direct:ou_...`). Allow `oc_...` <-> `ou_...`
 * matching strictly for `direct` scopes; `group` scopes always require exact
 * `chatId` equality to preserve cross-group and group->DM isolation.
 */
function matchesRecoveryTargetChat(
  rec: Pick<RestartRecoveryCardRecord, 'sessionKey' | 'chatId'>,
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

function loadRecords(now = Date.now()): RestartRecoveryCardRecord[] {
  const filePath = resolveRecoveryStorePath();
  if (!filePath) return [];
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RestartRecoveryCardRecord =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof item.sessionKey === 'string' &&
            typeof item.chatId === 'string' &&
            typeof item.abortedAt === 'number' &&
            now - item.abortedAt <= RECOVERY_TTL_MS &&
            (typeof item.cardId === 'string' || typeof item.cardMessageId === 'string'),
        ),
    );
  } catch (err) {
    log.warn(`failed to read restart recovery store: ${String(err)}`);
    return [];
  }
}

function writeRecords(records: RestartRecoveryCardRecord[]): void {
  const filePath = resolveRecoveryStorePath();
  if (!filePath) return;
  try {
    const trimmed = records.slice(-MAX_RECOVERY_ENTRIES);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(trimmed, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    log.warn(`failed to persist restart recovery store: ${String(err)}`);
  }
}

export function saveRestartRecoveryCard(record: RestartRecoveryCardRecord): void {
  if (!record.cardId && !record.cardMessageId) return;
  const now = Date.now();
  const normalized: RestartRecoveryCardRecord = {
    ...record,
    sessionKey: normalizeKey(record.sessionKey),
    accountId: (record.accountId ?? '').trim(),
    chatId: normalizeBareTarget(record.chatId),
    threadId: record.threadId?.trim() || undefined,
    replyToMessageId: record.replyToMessageId?.trim() || undefined,
    abortedAt: record.abortedAt || now,
  };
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
  log.info(
    `saved restart recovery card (cardId=${normalized.cardId ?? '-'}, messageId=${normalized.cardMessageId ?? '-'}, chat=${normalized.chatId}, thread=${normalized.threadId ?? '-'}, seq=${normalized.sequence})`,
  );
}

export function clearRestartRecoveryCard(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
}): void {
  const now = Date.now();
  const records = loadRecords(now);
  if (records.length === 0) return;
  const sk = normalizeKey(params.sessionKey);
  const acc = (params.accountId ?? '').trim();
  const chat = normalizeBareTarget(params.chatId);
  const thread = params.threadId?.trim() || '';
  const kept = records.filter((item) => {
    if (sk && item.sessionKey === sk) return false;
    if (
      chat &&
      matchesRecoveryTargetChat(item, chat, false) &&
      (!acc || item.accountId === acc) &&
      (item.threadId ?? '') === thread
    ) {
      return false;
    }
    return true;
  });
  if (kept.length !== records.length) {
    writeRecords(kept);
  }
}

export function findRestartRecoveryCard(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
}): RestartRecoveryCardRecord | undefined {
  const now = Date.now();
  const records = loadRecords(now);
  if (records.length === 0) return undefined;
  const sk = normalizeKey(params.sessionKey);
  const acc = (params.accountId ?? '').trim();
  const chat = normalizeBareTarget(params.chatId);
  const thread = params.threadId?.trim() || '';

  // 1. Exact sessionKey match (strict chatId match for groups; DM allows oc_ <-> direct:ou_)
  if (sk) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec.sessionKey === sk && matchesRecoveryTargetChat(rec, chat, true) && (!acc || rec.accountId === acc)) {
        return rec;
      }
    }
  }

  // 2. Exact (accountId, chatId, threadId) match — strictly require threadId equality
  // so a thread recovery card never captures a main-chat send or vice versa.
  // For DM records whose inbound chatId was `oc_...`, also match outbound `ou_...`
  // against the `direct:<ou_...>` target encoded in `rec.sessionKey`.
  // When caller supplies a sessionKey, refuse to cross-match a record from a different scope.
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
      if (matchesRecoveryTargetChat(rec, chat, false) && (!acc || rec.accountId === acc) && (rec.threadId ?? '') === thread) {
        return rec;
      }
    }
  }
  return undefined;
}

export function consumeRestartRecoveryCard(record: RestartRecoveryCardRecord): void {
  clearRestartRecoveryRuntimeState(record.sessionKey);
  clearRestartRecoveryCard({
    sessionKey: record.sessionKey,
    accountId: record.accountId,
    chatId: record.chatId,
    threadId: record.threadId,
  });
}

function recoveryLockKey(record: Pick<RestartRecoveryCardRecord, 'cardId' | 'cardMessageId' | 'sessionKey'>): string {
  return record.cardId?.trim() || record.cardMessageId?.trim() || normalizeKey(record.sessionKey);
}

export async function withRestartRecoveryLock<T>(
  record: Pick<RestartRecoveryCardRecord, 'cardId' | 'cardMessageId' | 'sessionKey'>,
  fn: () => Promise<T>,
): Promise<T> {
  const key = recoveryLockKey(record);
  const prev = recoveryQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  recoveryQueues.set(key, next);
  try {
    return await next;
  } finally {
    if (recoveryQueues.get(key) === next) {
      recoveryQueues.delete(key);
    }
  }
}

export function updateRestartRecoveryCardRecord(
  target: Pick<RestartRecoveryCardRecord, 'sessionKey' | 'accountId' | 'chatId' | 'threadId'>,
  patch: Partial<Pick<RestartRecoveryCardRecord, 'sequence' | 'resumedAt' | 'resumedRunId' | 'sessionId'>>,
): RestartRecoveryCardRecord | undefined {
  const now = Date.now();
  const records = loadRecords(now);
  if (records.length === 0) return undefined;
  const sk = normalizeKey(target.sessionKey);
  const acc = (target.accountId ?? '').trim();
  const chat = normalizeBareTarget(target.chatId);
  const thread = target.threadId?.trim() || '';
  let updated: RestartRecoveryCardRecord | undefined;
  const next = records.map((item) => {
    if (
      item.sessionKey === sk ||
      (item.accountId === acc && item.chatId === chat && (item.threadId ?? '') === thread)
    ) {
      updated = { ...item, ...patch };
      return updated;
    }
    return item;
  });
  if (updated) {
    writeRecords(next);
  }
  return updated;
}

export function clearRestartRecoveryRuntimeState(sessionKey?: string | null): void {
  const sk = normalizeKey(sessionKey);
  if (sk) {
    recoveryRuntimeBySession.delete(sk);
  }
}

function formatToolStepLabel(toolName: string): string {
  const clean = toolName.trim();
  if (!clean) return '工具调用';
  const lower = clean.toLowerCase();
  if (lower === 'exec' || lower === 'bash' || lower === 'shell') return '执行命令';
  if (lower === 'read' || lower === 'read_file' || lower === 'read_text_file') return '读取文件';
  if (lower === 'write' || lower === 'edit' || lower === 'write_file') return '写入文件';
  return clean.slice(0, 48);
}

function buildResumingCardText(rec: RestartRecoveryCardRecord, runtime?: RestartRecoveryRuntimeState): string {
  const statusLines: string[] = [RESTART_RESUMING_NOTICE];
  if (runtime && (runtime.toolStartedCount > 0 || runtime.activeTools.length > 0)) {
    const parts: string[] = [];
    if (runtime.toolCompletedCount > 0) {
      parts.push(`已完成 ${runtime.toolCompletedCount} 步工具调用`);
    } else if (runtime.toolStartedCount > 0) {
      parts.push(`已发起 ${runtime.toolStartedCount} 步工具调用`);
    }
    if (runtime.activeTools.length > 0) {
      parts.push(`当前：${runtime.activeTools.slice(-2).join('、')}`);
    }
    if (parts.length > 0) {
      statusLines.push(`> ${parts.join(' · ')}`);
    }
  }
  const statusBlock = statusLines.join('\n');
  const prior = rec.preAbortText?.trim();
  if (prior) {
    return `${prior}\n\n---\n${statusBlock}`;
  }
  return statusBlock;
}

export function getRestartRecoveryProgressSummary(rec: RestartRecoveryCardRecord): string | undefined {
  const sk = normalizeKey(rec.sessionKey);
  const runtime = recoveryRuntimeBySession.get(sk);
  const lines: string[] = [];
  if (rec.preAbortProgressText?.trim()) {
    lines.push(rec.preAbortProgressText.trim());
  }
  const resumedAt = runtime?.resumedAt ?? rec.resumedAt;
  if (resumedAt || (runtime && runtime.toolStartedCount > 0)) {
    const stepCount = runtime ? Math.max(runtime.toolCompletedCount, runtime.toolStartedCount) : 0;
    const detail = stepCount > 0 ? `服务重启后已自动恢复，续跑执行 ${stepCount} 步工具调用。` : '服务重启后已自动恢复并完成排查。';
    lines.push(`🔄 ${detail}`);
    if (runtime && runtime.recentSteps.length > 0) {
      lines.push(...runtime.recentSteps.slice(-6).map((step) => `- ${step}`));
    }
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}

async function pushRecoveryCardUpdate(params: {
  cfg: ClawdbotConfig;
  rec: RestartRecoveryCardRecord;
  card: ReturnType<typeof buildCardContent>;
  logContext: string;
}): Promise<number | undefined> {
  const { cfg, rec, card, logContext } = params;
  if (rec.cardId) {
    const nextSeq = (Number.isSafeInteger(rec.sequence) ? rec.sequence : 1) + 1;
    await updateCardKitCard({
      cfg,
      cardId: rec.cardId,
      card: toCardKit2(card),
      sequence: nextSeq,
      accountId: rec.accountId,
    });
    updateRestartRecoveryCardRecord(rec, { sequence: nextSeq });
    log.info(
      `updated restart recovery card (${logContext}, cardId=${rec.cardId}, seq=${nextSeq}, chat=${rec.chatId})`,
    );
    return nextSeq;
  }
  if (rec.cardMessageId) {
    await updateCardFeishu({
      cfg,
      messageId: rec.cardMessageId,
      card,
      accountId: rec.accountId,
    });
    log.info(
      `updated restart recovery IM card (${logContext}, messageId=${rec.cardMessageId}, chat=${rec.chatId})`,
    );
    return rec.sequence;
  }
  return undefined;
}

export async function observeRestartRecoveryRunStarted(params: {
  sessionKey?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  cfg?: ClawdbotConfig | null;
}): Promise<boolean> {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return false;
  const initial = findRestartRecoveryCard({ sessionKey: sk });
  if (!initial) return false;

  const now = Date.now();
  const existingRuntime = recoveryRuntimeBySession.get(sk);
  const runId = params.runId?.trim() || undefined;
  const sessionId = params.sessionId?.trim() || initial.sessionId;
  const isFirstResumeSignal = !existingRuntime || (runId && existingRuntime.runId && existingRuntime.runId !== runId);

  if (!existingRuntime) {
    recoveryRuntimeBySession.set(sk, {
      sessionKey: sk,
      runId,
      sessionId,
      resumedAt: now,
      lastProgressPushAt: 0,
      toolStartedCount: 0,
      toolCompletedCount: 0,
      activeTools: [],
      recentSteps: [],
    });
  } else {
    if (runId) existingRuntime.runId = runId;
    if (sessionId) existingRuntime.sessionId = sessionId;
  }

  if (!isFirstResumeSignal || !params.cfg) {
    return true;
  }

  return withRestartRecoveryLock(initial, async () => {
    const latest = findRestartRecoveryCard({ sessionKey: sk });
    if (!latest) return false;
    const runtime = recoveryRuntimeBySession.get(sk);
    updateRestartRecoveryCardRecord(latest, {
      resumedAt: runtime?.resumedAt ?? now,
      resumedRunId: runId ?? latest.resumedRunId,
      sessionId: sessionId ?? latest.sessionId,
    });
    const bodyText = buildResumingCardText(latest, runtime);
    const styledText = optimizeMarkdownStyle(bodyText, 1);
    const [safeText] = sanitizeTextSegmentsForCard([styledText]);
    const account = getLarkAccount(params.cfg!, latest.accountId);
    const resolvedFooter = (latest.resolvedFooter as Record<string, unknown> | undefined) ?? resolveFooterConfig(account.config?.footer);
    const card = buildCardContent('complete', {
      text: safeText || styledText,
      elapsedMs: Math.max(0, Date.now() - latest.createdAt),
      showToolUse: false,
      isRestartResuming: true,
      footer: resolvedFooter as any,
      footerMetrics: (sessionId ?? latest.sessionId) ? { sessionId: sessionId ?? latest.sessionId } : undefined,
      disableCharts: true,
    });
    try {
      await pushRecoveryCardUpdate({
        cfg: params.cfg!,
        rec: latest,
        card,
        logContext: 'resuming',
      });
      if (runtime) runtime.lastProgressPushAt = Date.now();
      return true;
    } catch (err) {
      log.warn(`failed to refresh restart recovery card to resuming state: ${String(err)}`);
      return false;
    }
  });
}

export async function observeRestartRecoveryToolEvent(params: {
  phase: 'start' | 'result';
  sessionKey?: string | null;
  toolName?: string | null;
  durationMs?: number;
  error?: unknown;
  cfg?: ClawdbotConfig | null;
}): Promise<boolean> {
  const sk = normalizeKey(params.sessionKey);
  if (!sk) return false;
  let runtime = recoveryRuntimeBySession.get(sk);
  if (!runtime) {
    const pending = findRestartRecoveryCard({ sessionKey: sk });
    if (!pending) return false;
    runtime = {
      sessionKey: sk,
      sessionId: pending.sessionId,
      resumedAt: pending.resumedAt ?? Date.now(),
      lastProgressPushAt: 0,
      toolStartedCount: 0,
      toolCompletedCount: 0,
      activeTools: [],
      recentSteps: [],
    };
    recoveryRuntimeBySession.set(sk, runtime);
  }

  const label = formatToolStepLabel(params.toolName ?? '');
  if (params.phase === 'start') {
    runtime.toolStartedCount += 1;
    runtime.activeTools.push(label);
    if (runtime.activeTools.length > 6) {
      runtime.activeTools = runtime.activeTools.slice(-6);
    }
  } else {
    runtime.toolCompletedCount += 1;
    const idx = runtime.activeTools.lastIndexOf(label);
    if (idx >= 0) runtime.activeTools.splice(idx, 1);
    const durStr =
      typeof params.durationMs === 'number' && Number.isFinite(params.durationMs) && params.durationMs >= 100
        ? ` (${(params.durationMs / 1000).toFixed(1)}s)`
        : '';
    const suffix = params.error ? ' [失败]' : '';
    runtime.recentSteps.push(`${label}${durStr}${suffix}`);
    if (runtime.recentSteps.length > MAX_RECOVERY_TOOL_HISTORY) {
      runtime.recentSteps = runtime.recentSteps.slice(-MAX_RECOVERY_TOOL_HISTORY);
    }
  }

  if (!params.cfg) return true;
  const throttleMs = progressThrottleMsOverride ?? DEFAULT_PROGRESS_THROTTLE_MS;
  const now = Date.now();
  if (now - runtime.lastProgressPushAt < throttleMs) {
    return false;
  }

  const initial = findRestartRecoveryCard({ sessionKey: sk });
  if (!initial) return false;

  return withRestartRecoveryLock(initial, async () => {
    const latest = findRestartRecoveryCard({ sessionKey: sk });
    if (!latest) return false;
    const currentRuntime = recoveryRuntimeBySession.get(sk);
    if (!currentRuntime) return false;
    if (Date.now() - currentRuntime.lastProgressPushAt < throttleMs) return false;

    const bodyText = buildResumingCardText(latest, currentRuntime);
    const styledText = optimizeMarkdownStyle(bodyText, 1);
    const [safeText] = sanitizeTextSegmentsForCard([styledText]);
    const account = getLarkAccount(params.cfg!, latest.accountId);
    const resolvedFooter = (latest.resolvedFooter as Record<string, unknown> | undefined) ?? resolveFooterConfig(account.config?.footer);
    const card = buildCardContent('complete', {
      text: safeText || styledText,
      elapsedMs: Math.max(0, Date.now() - latest.createdAt),
      showToolUse: false,
      isRestartResuming: true,
      footer: resolvedFooter as any,
      footerMetrics: (currentRuntime.sessionId ?? latest.sessionId)
        ? { sessionId: currentRuntime.sessionId ?? latest.sessionId }
        : undefined,
      disableCharts: true,
    });
    try {
      await pushRecoveryCardUpdate({
        cfg: params.cfg!,
        rec: latest,
        card,
        logContext: `progress:${params.phase}`,
      });
      currentRuntime.lastProgressPushAt = Date.now();
      return true;
    } catch (err) {
      log.warn(`failed to push restart recovery tool progress: ${String(err)}`);
      return false;
    }
  });
}

export async function finalizeRestartRecoveryFailure(params: {
  sessionKey?: string | null;
  runId?: string | null;
  error?: unknown;
  cfg?: ClawdbotConfig | null;
}): Promise<boolean> {
  const sk = normalizeKey(params.sessionKey);
  if (!sk || !params.cfg) return false;
  if (isGatewayRestartStopping()) {
    log.info(`skipping failure finalization for restart recovery card during gateway shutdown (session=${sk})`);
    return false;
  }
  const initial = findRestartRecoveryCard({ sessionKey: sk });
  if (!initial) return false;

  return withRestartRecoveryLock(initial, async () => {
    const latest = findRestartRecoveryCard({ sessionKey: sk });
    if (!latest) return false;
    const rawErr =
      params.error instanceof Error
        ? params.error.message
        : typeof params.error === 'string'
          ? params.error
          : String(params.error ?? '未知错误');
    const cleanErr = rawErr.replace(/\s+/g, ' ').trim().slice(0, 400) || '自动恢复执行失败，请重新发起提问。';
    const progressText = getRestartRecoveryProgressSummary(latest);
    const account = getLarkAccount(params.cfg!, latest.accountId);
    const resolvedFooter = resolveFooterConfig(
      (latest.resolvedFooter as Record<string, unknown> | undefined) ?? account.config?.footer,
    );
    const footerMetrics = await resolveBackgroundFooterMetrics({
      cfg: params.cfg!,
      sessionKey: latest.sessionKey,
      runId: params.runId?.trim() || latest.resumedRunId,
      sessionId: latest.sessionId,
      resolvedFooter,
    });
    const bodyText = `⚠️ **服务重启后的自动恢复排查失败**\n\n${cleanErr}\n\n请直接回复重试。`;
    const [safeText] = sanitizeTextSegmentsForCard([bodyText]);
    const card = buildCardContent('complete', {
      text: safeText || bodyText,
      progressText,
      elapsedMs: Math.max(0, Date.now() - latest.createdAt),
      showToolUse: false,
      isError: true,
      footer: resolvedFooter as any,
      footerMetrics: footerMetrics ?? (latest.sessionId ? { sessionId: latest.sessionId } : undefined),
      disableCharts: true,
    });
    try {
      await pushRecoveryCardUpdate({
        cfg: params.cfg!,
        rec: latest,
        card,
        logContext: 'recovery_failed',
      });
    } catch (err) {
      log.warn(`failed to finalize failed restart recovery card: ${String(err)}`);
    } finally {
      consumeRestartRecoveryCard(latest);
    }
    return true;
  });
}

function routeHintKey(accountId: string | null | undefined, targetId: string | null | undefined): string {
  return `${(accountId ?? '').trim()}\0${normalizeBareTarget(targetId)}`;
}

export function recordOutboundSessionRouteHint(params: {
  accountId?: string | null;
  targetId?: string | null;
  sessionKey?: string | null;
  threadId?: string | null;
  runId?: string | null;
  replyKind?: string | null;
  sessionId?: string | null;
}): void {
  const target = normalizeBareTarget(params.targetId);
  if (!target) return;
  const now = Date.now();
  for (const [k, v] of routeHints.entries()) {
    if (now - v.recordedAt > ROUTE_HINT_TTL_MS) routeHints.delete(k);
  }
  const key = routeHintKey(params.accountId, target);
  const existing = routeHints.get(key);
  const sameSession =
    existing &&
    (!params.sessionKey?.trim() ||
      !existing.sessionKey ||
      existing.sessionKey.toLowerCase() === params.sessionKey.trim().toLowerCase());
  routeHints.set(key, {
    accountId: (params.accountId ?? '').trim(),
    targetId: target,
    sessionKey: params.sessionKey?.trim() || (sameSession ? existing.sessionKey : undefined),
    threadId: params.threadId?.trim() || (sameSession ? existing.threadId : undefined),
    runId: params.runId?.trim() || (sameSession ? existing.runId : undefined),
    replyKind: params.replyKind?.trim() || (sameSession ? existing.replyKind : undefined),
    sessionId: params.sessionId?.trim() || (sameSession ? existing.sessionId : undefined),
    recordedAt: now,
  });
}

export function peekOutboundSessionRouteHint(params: {
  accountId?: string | null;
  targetId?: string | null;
}): OutboundSessionRouteHint | undefined {
  const key = routeHintKey(params.accountId, params.targetId);
  const hit = routeHints.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.recordedAt > ROUTE_HINT_TTL_MS) {
    routeHints.delete(key);
    return undefined;
  }
  return hit;
}
