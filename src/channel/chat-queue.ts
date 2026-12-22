/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Process-level chat task queue shared across channel, messaging, tools and
 * card layers. It serializes one account/chat/topic and also owns bounded
 * recall tombstones for in-flight delivery suppression.
 */

type QueueStatus = 'queued' | 'immediate';
export type InboundQueueLane = 'main' | 'control' | 'btw';

export interface ActiveDispatcherEntry {
  accountId?: string;
  chatId?: string;
  sourceMessageId?: string;
  rootMessageId?: string;
  threadId?: string;
  requesterId?: string;
  isQueuedFollowup?: boolean;
  suppressDelivery?: (reason: string) => void;
  abortCard: () => Promise<void>;
  abortController?: AbortController;
}

interface RecallScope {
  accountId: string;
  chatId: string;
  messageId?: string;
  sourceMessageId?: string;
  rootMessageId?: string;
  threadId?: string;
}

const chatQueues = new Map<string, Promise<void>>();
const activeDispatchers = new Map<string, Set<ActiveDispatcherEntry>>();
const recalledMessages = new Map<string, number>();
const RECALL_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECALL_TOMBSTONES = 50_000;

export function threadScopedKey(base: string, threadId?: string): string {
  return threadId ? `${base}:thread:${threadId}` : base;
}

export function buildQueueKey(accountId: string, chatId: string, threadId?: string): string {
  return threadScopedKey(`${accountId}:${chatId}`, threadId);
}

export function buildLaneQueueKey(params: {
  accountId: string;
  chatId: string;
  threadId?: string;
  lane?: InboundQueueLane;
  messageId?: string;
}): string {
  const baseKey = buildQueueKey(params.accountId, params.chatId, params.threadId);
  if (params.lane === 'btw') {
    const id = params.messageId?.trim();
    return id ? `${baseKey}:btw:${id}` : `${baseKey}:btw`;
  }
  if (params.lane === 'control') {
    return `${baseKey}:control`;
  }
  return baseKey;
}

function recallKey(accountId: string, chatId: string, messageId: string): string {
  return `${accountId}:${chatId}:message:${messageId}`;
}

function pruneRecallTombstones(now = Date.now()): void {
  for (const [key, expiresAt] of recalledMessages) {
    if (expiresAt <= now) recalledMessages.delete(key);
  }
  if (recalledMessages.size <= MAX_RECALL_TOMBSTONES) return;
  const overflow = recalledMessages.size - MAX_RECALL_TOMBSTONES;
  for (const key of [...recalledMessages.keys()].slice(0, overflow)) {
    recalledMessages.delete(key);
  }
}

export function recordRecalledMessage(params: { accountId: string; chatId: string; messageId: string }): boolean {
  const { accountId, chatId, messageId } = params;
  if (!accountId || !chatId || !messageId) return false;
  const now = Date.now();
  pruneRecallTombstones(now);
  const key = recallKey(accountId, chatId, messageId);
  recalledMessages.delete(key);
  recalledMessages.set(key, now + RECALL_TOMBSTONE_TTL_MS);
  pruneRecallTombstones(now);
  return true;
}

export function isRecalledMessageOrTopic(params: RecallScope): boolean {
  const { accountId, chatId } = params;
  if (!accountId || !chatId) return false;
  pruneRecallTombstones();
  const candidates = [params.messageId, params.sourceMessageId, params.rootMessageId, params.threadId].filter(
    (value): value is string => Boolean(value),
  );
  return candidates.some((messageId) => recalledMessages.has(recallKey(accountId, chatId, messageId)));
}

function suppressAndAbort(entry: ActiveDispatcherEntry): void {
  entry.suppressDelivery?.('source_message_recalled');
  if (!entry.abortController?.signal.aborted) {
    entry.abortController?.abort('source_message_recalled');
  }
}

export function registerActiveDispatcher(key: string, entry: ActiveDispatcherEntry): boolean {
  if (
    entry.accountId &&
    entry.chatId &&
    isRecalledMessageOrTopic({
      accountId: entry.accountId,
      chatId: entry.chatId,
      sourceMessageId: entry.sourceMessageId,
      rootMessageId: entry.rootMessageId,
      threadId: entry.threadId,
    })
  ) {
    suppressAndAbort(entry);
    return false;
  }
  let entries = activeDispatchers.get(key);
  if (!entries) {
    entries = new Set<ActiveDispatcherEntry>();
    activeDispatchers.set(key, entries);
  }
  entries.add(entry);
  return true;
}

export function unregisterActiveDispatcher(key: string, entry?: ActiveDispatcherEntry): void {
  if (!entry) {
    activeDispatchers.delete(key);
    return;
  }
  const entries = activeDispatchers.get(key);
  if (!entries) return;
  entries.delete(entry);
  if (entries.size === 0) {
    activeDispatchers.delete(key);
  }
}

export function getActiveDispatcher(key: string): ActiveDispatcherEntry | undefined {
  const entries = activeDispatchers.get(key);
  if (!entries || entries.size === 0) return undefined;
  let lastAny: ActiveDispatcherEntry | undefined;
  let lastRunning: ActiveDispatcherEntry | undefined;
  for (const entry of entries) {
    lastAny = entry;
    if (!entry.isQueuedFollowup) {
      lastRunning = entry;
    }
  }
  return lastRunning ?? lastAny;
}

export function cancelActiveDispatchersForRecall(params: {
  accountId: string;
  chatId: string;
  messageId: string;
}): number {
  let cancelled = 0;
  for (const [key, entries] of activeDispatchers) {
    for (const entry of [...entries]) {
      if (entry.accountId !== params.accountId || entry.chatId !== params.chatId) continue;
      if (![entry.sourceMessageId, entry.rootMessageId, entry.threadId].includes(params.messageId)) continue;
      entries.delete(entry);
      suppressAndAbort(entry);
      cancelled += 1;
    }
    if (entries.size === 0) {
      activeDispatchers.delete(key);
    }
  }
  return cancelled;
}

export function hasActiveTask(key: string): boolean {
  return chatQueues.has(key);
}

export function enqueueFeishuChatTask(params: {
  accountId: string;
  chatId: string;
  threadId?: string;
  lane?: InboundQueueLane;
  messageId?: string;
  task: () => Promise<void>;
}): { status: QueueStatus; promise: Promise<void>; queueKey: string } {
  const { accountId, chatId, threadId, lane, messageId, task } = params;
  const key = buildLaneQueueKey({ accountId, chatId, threadId, lane, messageId });
  const prev = chatQueues.get(key) ?? Promise.resolve();
  const status: QueueStatus = chatQueues.has(key) ? 'queued' : 'immediate';

  const taskPromise = prev.then(task, task);
  chatQueues.set(key, taskPromise);
  const cleanup = (): void => {
    if (chatQueues.get(key) === taskPromise) chatQueues.delete(key);
  };
  taskPromise.then(cleanup, cleanup);
  return { status, promise: taskPromise, queueKey: key };
}

export function _resetChatQueueState(): void {
  chatQueues.clear();
  activeDispatchers.clear();
  recalledMessages.clear();
}
