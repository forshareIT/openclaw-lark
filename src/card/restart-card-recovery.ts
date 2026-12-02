import * as fs from 'node:fs';
import * as path from 'node:path';
import { larkLogger } from '../core/lark-logger';
import { stripFeishuTargetPrefix } from '../core/feishu-message-id';

const log = larkLogger('card/restart-recovery');

const RECOVERY_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_RECOVERY_ENTRIES = 128;
const ROUTE_HINT_TTL_MS = 15 * 1000; // 15 seconds (bridging reply_payload_sending -> outbound)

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

let gatewayStopping = false;
let storePathOverride: string | null | undefined = undefined;
const routeHints = new Map<string, OutboundSessionRouteHint>();

export function markGatewayStopping(): void {
  gatewayStopping = true;
}

export function isGatewayRestartStopping(): boolean {
  return gatewayStopping;
}

export function _resetRestartCardRecoveryForTesting(storePath?: string | null): void {
  gatewayStopping = false;
  storePathOverride = storePath;
  routeHints.clear();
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
    if (chat && item.chatId === chat && (!acc || item.accountId === acc) && (item.threadId ?? '') === thread) {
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

  // 1. Exact sessionKey match (also guard against chat mismatch)
  if (sk) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec.sessionKey === sk && (!chat || rec.chatId === chat) && (!acc || rec.accountId === acc)) {
        return rec;
      }
    }
  }

  // 2. Exact (accountId, chatId, threadId) match — strictly require threadId equality
  // so a thread recovery card never captures a main-chat send or vice versa.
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

export function consumeRestartRecoveryCard(record: RestartRecoveryCardRecord): void {
  clearRestartRecoveryCard({
    sessionKey: record.sessionKey,
    accountId: record.accountId,
    chatId: record.chatId,
    threadId: record.threadId,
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
