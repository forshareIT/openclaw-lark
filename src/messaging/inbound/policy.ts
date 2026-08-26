/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Access control policies for the Lark/Feishu channel plugin.
 *
 * Provides allowlist matching, group configuration lookup, tool policy
 * extraction, and group access checks.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChannelGroupContext } from 'openclaw/plugin-sdk/channel-contract';
import type { GroupToolPolicyConfig } from 'openclaw/plugin-sdk/channel-policy';
import type { FeishuConfig, FeishuGroupConfig } from '../../core/types';
import { getLarkAccount } from '../../core/accounts';

import { getChatInfo } from '../../core/chat-info-cache';

const ORDINARY_GROUP_TOPIC_ROOT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ORDINARY_GROUP_TOPIC_ROOTS = 50_000;
const MAX_TOPIC_ROOT_ID_CHARS = 512;
const MAX_TOPIC_ROOT_JOURNAL_BYTES = 16 * 1024 * 1024;
const COMPACT_TOPIC_ROOT_JOURNAL_BYTES = 8 * 1024 * 1024;
const COMPACT_TOPIC_ROOT_WRITE_COUNT = 500;

interface TopicRootRecord {
  accountId: string;
  chatId: string;
  topicId: string;
  expiresAt: number;
}

export interface ResolvedFeishuReplyContextConfig {
  enabled: boolean;
  maxChars: number;
  perMessageMaxChars: number;
  structuredMaxChars: number;
  maxItems: number;
  structuredForward: boolean;
  retrieval: 'off' | 'on-truncation' | 'always';
}

const ordinaryGroupTopicRoots = new Map<string, TopicRootRecord>();
let persistenceLoaded = false;
let persistencePath: string | undefined;
let persistedWrites = 0;
let persistenceWarningEmitted = false;

function topicRootKey(params: Pick<TopicRootRecord, 'accountId' | 'chatId' | 'topicId'>): string {
  return JSON.stringify([params.accountId, params.chatId, params.topicId]);
}

function validTopicRootPart(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TOPIC_ROOT_ID_CHARS;
}

function resolveTopicRootPersistencePath(): string | undefined {
  const home = String(process.env.OPENCLAW_HOME ?? process.env.OPENCLAW_STATE_DIR ?? '').trim();
  if (!home || !path.isAbsolute(home)) return undefined;
  return path.join(home, 'state', 'lark-ordinary-group-topic-roots.jsonl');
}

function warnPersistenceOnce(error: unknown): void {
  if (persistenceWarningEmitted) return;
  persistenceWarningEmitted = true;
  console.warn(
    `[feishu/topic-root-registry] persistence unavailable; continuing process-local: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function pruneOrdinaryGroupTopicRoots(now = Date.now()): void {
  for (const [key, value] of ordinaryGroupTopicRoots) {
    if (value.expiresAt <= now) ordinaryGroupTopicRoots.delete(key);
  }
  while (ordinaryGroupTopicRoots.size > MAX_ORDINARY_GROUP_TOPIC_ROOTS) {
    const oldest = ordinaryGroupTopicRoots.keys().next().value;
    if (!oldest) break;
    ordinaryGroupTopicRoots.delete(oldest);
  }
}

function compactTopicRootJournal(filePath: string): void {
  try {
    const now = Date.now();
    pruneOrdinaryGroupTopicRoots(now);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${filePath}.${process.pid}.${now}.tmp`;
    const lines = [...ordinaryGroupTopicRoots.values()].map((value) =>
      JSON.stringify({
        v: 1,
        account_id: value.accountId,
        chat_id: value.chatId,
        topic_id: value.topicId,
        expires_at: value.expiresAt,
      }),
    );
    fs.writeFileSync(tempPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tempPath, filePath);
    persistedWrites = 0;
  } catch (error) {
    warnPersistenceOnce(error);
  }
}

function loadTopicRootJournal(filePath: string): void {
  try {
    if (!fs.existsSync(filePath)) return;
    const stat = fs.statSync(filePath);
    let raw: string;
    let oversized = false;
    if (stat.size > MAX_TOPIC_ROOT_JOURNAL_BYTES) {
      oversized = true;
      const fd = fs.openSync(filePath, 'r');
      try {
        const buffer = Buffer.alloc(MAX_TOPIC_ROOT_JOURNAL_BYTES);
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
        raw = buffer.subarray(0, bytesRead).toString('utf8');
        const firstNewline = raw.indexOf('\n');
        raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : '';
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(filePath, 'utf8');
    }
    const now = Date.now();
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const accountId = record.account_id;
      const chatId = record.chat_id;
      const topicId = record.topic_id;
      const expiresAt = Number(record.expires_at);
      if (
        record.v !== 1 ||
        !validTopicRootPart(accountId) ||
        !validTopicRootPart(chatId) ||
        !validTopicRootPart(topicId) ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= now
      ) {
        continue;
      }
      const key = topicRootKey({ accountId, chatId, topicId });
      ordinaryGroupTopicRoots.delete(key);
      ordinaryGroupTopicRoots.set(key, { accountId, chatId, topicId, expiresAt });
    }
    pruneOrdinaryGroupTopicRoots(now);
    if (oversized || stat.size > COMPACT_TOPIC_ROOT_JOURNAL_BYTES) compactTopicRootJournal(filePath);
  } catch (error) {
    warnPersistenceOnce(error);
  }
}

function ensureTopicRootPersistenceLoaded(): void {
  const filePath = resolveTopicRootPersistencePath();
  if (persistenceLoaded && persistencePath === filePath) return;
  persistenceLoaded = true;
  persistencePath = filePath;
  if (filePath) loadTopicRootJournal(filePath);
}

function persistTopicRoot(value: TopicRootRecord): void {
  if (!persistencePath) return;
  try {
    fs.mkdirSync(path.dirname(persistencePath), { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      persistencePath,
      `${JSON.stringify({
        v: 1,
        account_id: value.accountId,
        chat_id: value.chatId,
        topic_id: value.topicId,
        expires_at: value.expiresAt,
      })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    persistedWrites += 1;
    if (
      persistedWrites >= COMPACT_TOPIC_ROOT_WRITE_COUNT ||
      fs.statSync(persistencePath).size > COMPACT_TOPIC_ROOT_JOURNAL_BYTES
    ) {
      compactTopicRootJournal(persistencePath);
    }
  } catch (error) {
    warnPersistenceOnce(error);
  }
}

export function rememberFeishuOrdinaryGroupTopicRoot(
  params: Pick<TopicRootRecord, 'accountId' | 'chatId' | 'topicId'>,
): void {
  if (
    !validTopicRootPart(params.accountId) ||
    !validTopicRootPart(params.chatId) ||
    !validTopicRootPart(params.topicId)
  ) {
    return;
  }
  ensureTopicRootPersistenceLoaded();
  const now = Date.now();
  pruneOrdinaryGroupTopicRoots(now);
  const key = topicRootKey(params);
  const value = { ...params, expiresAt: now + ORDINARY_GROUP_TOPIC_ROOT_TTL_MS };
  ordinaryGroupTopicRoots.delete(key);
  ordinaryGroupTopicRoots.set(key, value);
  persistTopicRoot(value);
}

export function isKnownFeishuOrdinaryGroupTopicRoot(
  params: Pick<TopicRootRecord, 'accountId' | 'chatId' | 'topicId'>,
): boolean {
  if (
    !validTopicRootPart(params.accountId) ||
    !validTopicRootPart(params.chatId) ||
    !validTopicRootPart(params.topicId)
  ) {
    return false;
  }
  ensureTopicRootPersistenceLoaded();
  const now = Date.now();
  pruneOrdinaryGroupTopicRoots(now);
  const key = topicRootKey(params);
  const value = ordinaryGroupTopicRoots.get(key);
  if (!value || value.expiresAt <= now) {
    ordinaryGroupTopicRoots.delete(key);
    return false;
  }
  return true;
}

export function clearFeishuOrdinaryGroupTopicRootsForTests(): void {
  ordinaryGroupTopicRoots.clear();
  persistenceLoaded = true;
  persistencePath = resolveTopicRootPersistencePath();
  persistedWrites = 0;
}

export function reloadFeishuOrdinaryGroupTopicRootsForTests(): void {
  ordinaryGroupTopicRoots.clear();
  persistenceLoaded = false;
  persistencePath = undefined;
  persistedWrites = 0;
  ensureTopicRootPersistenceLoaded();
}

export const DEFAULT_FEISHU_REPLY_CONTEXT_CONFIG: Readonly<ResolvedFeishuReplyContextConfig> = Object.freeze({
  enabled: true,
  maxChars: 5000,
  perMessageMaxChars: 1800,
  structuredMaxChars: 16000,
  maxItems: 50,
  structuredForward: true,
  retrieval: 'on-truncation',
});

// ---------------------------------------------------------------------------
// Allowlist matching
// ---------------------------------------------------------------------------

export interface FeishuAllowlistMatch {
  allowed: boolean;
  matchKey?: string;
  matchSource?: 'wildcard' | 'id' | 'name';
}

/**
 * Check whether a sender is permitted by a given allowlist.
 *
 * Entries are normalised to lowercase strings before comparison.
 * A single "*" entry acts as a wildcard that matches everyone.
 * When the allowlist is empty the result is `{ allowed: false }`.
 */
export function resolveFeishuAllowlistMatch(params: {
  allowFrom: Array<string | number>;
  senderId: string;
  senderName?: string | null;
}): FeishuAllowlistMatch {
  const allowFrom = params.allowFrom.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean);

  if (allowFrom.length === 0) {
    return { allowed: false };
  }

  // Wildcard: allow everyone
  if (allowFrom.includes('*')) {
    return { allowed: true, matchKey: '*', matchSource: 'wildcard' };
  }

  // Match by sender ID
  const senderId = params.senderId.toLowerCase();
  if (allowFrom.includes(senderId)) {
    return { allowed: true, matchKey: senderId, matchSource: 'id' };
  }

  /*  // Match by sender display name
  const senderName = params.senderName?.toLowerCase();
  if (senderName && allowFrom.includes(senderName)) {
    return { allowed: true, matchKey: senderName, matchSource: 'name' };
  }*/

  return { allowed: false };
}

// ---------------------------------------------------------------------------
// Group configuration lookup
// ---------------------------------------------------------------------------

/**
 * Look up the per-group configuration by group ID.
 *
 * Performs a case-insensitive lookup against the keys in `cfg.groups`.
 * Returns `undefined` when no matching group entry is found.
 */
export function resolveFeishuGroupConfig(params: {
  cfg?: FeishuConfig;
  groupId?: string | null;
}): FeishuGroupConfig | undefined {
  const groups = params.cfg?.groups ?? {};
  const groupId = params.groupId?.trim();
  if (!groupId) {
    return undefined;
  }

  // Direct (exact-key) lookup first
  const direct = groups[groupId];
  if (direct) {
    return direct;
  }

  // Case-insensitive fallback
  const lowered = groupId.toLowerCase();
  const matchKey = Object.keys(groups).find((key) => key.toLowerCase() === lowered);
  return matchKey ? groups[matchKey] : undefined;
}

export function resolveFeishuTopicReply(params: {
  groupConfig?: FeishuGroupConfig;
  defaultConfig?: FeishuGroupConfig;
  accountFeishuCfg?: FeishuConfig;
}): boolean {
  return (
    params.groupConfig?.topicReply ?? params.defaultConfig?.topicReply ?? params.accountFeishuCfg?.topicReply ?? false
  );
}

export function resolveFeishuReplyContextConfig(params: {
  groupConfig?: FeishuGroupConfig;
  defaultConfig?: FeishuGroupConfig;
  accountFeishuCfg?: FeishuConfig;
}): ResolvedFeishuReplyContextConfig {
  const sources = [
    params.groupConfig?.replyContext,
    params.defaultConfig?.replyContext,
    params.accountFeishuCfg?.replyContext,
  ];
  const pick = <K extends keyof ResolvedFeishuReplyContextConfig>(key: K): ResolvedFeishuReplyContextConfig[K] => {
    for (const source of sources) {
      if (source?.[key] !== undefined) {
        return source[key] as ResolvedFeishuReplyContextConfig[K];
      }
    }
    return DEFAULT_FEISHU_REPLY_CONTEXT_CONFIG[key];
  };
  const maxChars = pick('maxChars');
  return {
    enabled: pick('enabled'),
    maxChars,
    perMessageMaxChars: Math.min(2000, maxChars, pick('perMessageMaxChars')),
    structuredMaxChars: pick('structuredMaxChars'),
    maxItems: pick('maxItems'),
    structuredForward: pick('structuredForward'),
    retrieval: pick('retrieval'),
  };
}

export async function resolveFeishuOrdinaryGroupTopicReply(params: {
  cfg: Parameters<typeof getChatInfo>[0]['cfg'];
  chatId: string;
  accountId: string;
  groupConfig?: FeishuGroupConfig;
  defaultConfig?: FeishuGroupConfig;
  accountFeishuCfg?: FeishuConfig;
}): Promise<boolean> {
  if (!resolveFeishuTopicReply(params)) return false;
  const info = await getChatInfo({
    cfg: params.cfg,
    chatId: params.chatId,
    accountId: params.accountId,
  });
  return info?.chatMode === 'group' && info.groupMessageType === 'chat';
}

export function resolveFeishuTopicId(params: {
  topicReply: boolean;
  rootId?: string;
  threadId?: string;
  messageId?: string;
  seedFromMessageId?: boolean;
}): string | undefined {
  if (params.topicReply) {
    if (params.seedFromMessageId && params.messageId) return params.messageId;
    return params.rootId || params.threadId || params.messageId || undefined;
  }
  return params.threadId || params.rootId || undefined;
}

// ---------------------------------------------------------------------------
// Group tool policy
// ---------------------------------------------------------------------------

/**
 * Extract the tool policy configuration from the group config that
 * corresponds to the given group context.
 *
 * ★ 多账号配置隔离：SDK 回调传入的 params.cfg 是顶层全局配置，
 *   cfg.channels.feishu 不包含 per-account 的覆盖值。
 *   这里通过 getLarkAccount() 获取当前 account 合并后的配置，
 *   确保每个账号的 groups / tool policy 配置独立生效。
 */
export function resolveFeishuGroupToolPolicy(params: ChannelGroupContext): GroupToolPolicyConfig | undefined {
  // 使用 getLarkAccount 获取 per-account 合并后的飞书渠道配置，
  // 而非直接读取 cfg.channels.feishu（顶层全局配置）。
  const account = getLarkAccount(params.cfg, params.accountId ?? undefined);
  const accountFeishuCfg = account.config;
  if (!accountFeishuCfg) {
    return undefined;
  }

  const groupConfig = resolveFeishuGroupConfig({
    cfg: accountFeishuCfg,
    groupId: params.groupId,
  });

  return groupConfig?.tools;
}

// ---------------------------------------------------------------------------
// Group access gate
// ---------------------------------------------------------------------------

/**
 * Determine whether an inbound group message should be processed.
 *
 * - `disabled` --> always rejected
 * - `open`     --> always allowed
 * - `allowlist` --> allowed only when the sender matches the allowlist
 */
export function isFeishuGroupAllowed(params: {
  groupPolicy: 'open' | 'allowlist' | 'disabled';
  allowFrom: Array<string | number>;
  senderId: string;
  senderName?: string | null;
}): boolean {
  const { groupPolicy } = params;
  if (groupPolicy === 'disabled') {
    return false;
  }
  if (groupPolicy === 'open') {
    return true;
  }
  // allowlist
  return resolveFeishuAllowlistMatch(params).allowed;
}

// ---------------------------------------------------------------------------
// Legacy compat: groupAllowFrom splitting
// ---------------------------------------------------------------------------

/**
 * Split a raw `groupAllowFrom` array into legacy chat-ID entries
 * (`oc_xxx`) and sender-level entries.
 *
 * Older Feishu configs used `groupAllowFrom` with `oc_xxx` chat IDs to
 * control which groups are allowed.  The correct semantic (aligned with
 * Telegram) is sender IDs.  This function separates the two concerns so
 * both layers can work independently.
 */
export function splitLegacyGroupAllowFrom(rawGroupAllowFrom: Array<string | number>): {
  legacyChatIds: string[];
  senderAllowFrom: string[];
} {
  const legacyChatIds: string[] = [];
  const senderAllowFrom: string[] = [];
  for (const entry of rawGroupAllowFrom) {
    const str = String(entry);
    if (str.startsWith('oc_')) {
      legacyChatIds.push(str);
    } else {
      senderAllowFrom.push(str);
    }
  }
  return { legacyChatIds, senderAllowFrom };
}

// ---------------------------------------------------------------------------
// Sender policy context resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the effective sender-level group policy and the merged
 * `allowFrom` list for sender filtering within a group.
 *
 * The precedence chain for `senderPolicy` is:
 *   per-group `groupPolicy` > default ("*") group `groupPolicy` >
 *   global `groupPolicy` > "open" (default).
 *
 * The `senderAllowFrom` is the union of global (non-oc_) entries,
 * per-group entries, and default ("*") entries (when no per-group config).
 */
export function resolveGroupSenderPolicyContext(params: {
  groupConfig?: FeishuGroupConfig;
  defaultConfig?: FeishuGroupConfig;
  accountFeishuCfg?: FeishuConfig;
  senderGroupAllowFrom: Array<string | number>;
}): {
  senderPolicy: 'open' | 'allowlist' | 'disabled';
  senderAllowFrom: Array<string | number>;
} {
  const { groupConfig, defaultConfig, accountFeishuCfg, senderGroupAllowFrom } = params;

  const senderPolicy: 'open' | 'allowlist' | 'disabled' =
    groupConfig?.groupPolicy ?? defaultConfig?.groupPolicy ?? accountFeishuCfg?.groupPolicy ?? 'open';

  const senderAllowFrom: Array<string | number> = [
    ...senderGroupAllowFrom,
    ...(groupConfig?.allowFrom ?? []),
    ...(!groupConfig && defaultConfig?.allowFrom ? defaultConfig.allowFrom : []),
  ];

  return { senderPolicy, senderAllowFrom };
}
