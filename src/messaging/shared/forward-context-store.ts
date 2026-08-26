/**
 * Process-local registry for expanded Feishu merge_forward context. Every
 * opaque reference is scoped to the originating account + chat + canonical
 * topic/thread so it cannot be replayed from another conversation.
 */

import { randomBytes } from 'node:crypto';
import type { ForwardedMessageEntry } from '../converters/types';
import type { ResourceDescriptor } from '../types';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CONTEXT_BYTES = 16 * 1024 * 1024;
const MAX_STORE_BYTES = 64 * 1024 * 1024;
const MAX_CONTEXTS = 512;
const MAX_STORED_ENTRIES = 2000;
const MAX_RESOURCES_PER_ENTRY = 20;
const MAX_METADATA_CHARS = 1024;

interface StoredForwardEntry extends Omit<ForwardedMessageEntry, 'resources'> {
  resources: ResourceDescriptor[];
  storeTruncated?: boolean;
}

interface StoredForwardContext {
  accountId: string;
  chatId: string;
  topicId: string;
  rootMessageId: string;
  entries: StoredForwardEntry[];
  knownItems: number;
  sourceComplete: boolean;
  storeTruncated: boolean;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface RegisteredForwardContext {
  contextRef: string;
  expiresAt: number;
  storedItems: number;
  sourceComplete: boolean;
  storeTruncated: boolean;
}

const contexts = new Map<string, StoredForwardContext>();
let totalBytes = 0;

function removeContext(contextRef: string): void {
  const prior = contexts.get(contextRef);
  if (!prior) return;
  contexts.delete(contextRef);
  totalBytes = Math.max(0, totalBytes - prior.sizeBytes);
}

function prune(now = Date.now()): void {
  for (const [contextRef, entry] of contexts) {
    if (entry.expiresAt <= now) removeContext(contextRef);
  }
  while (contexts.size >= MAX_CONTEXTS || totalBytes > MAX_STORE_BYTES) {
    const oldest = contexts.keys().next().value;
    if (!oldest) break;
    removeContext(oldest);
  }
}

function boundText(value: unknown, maxChars = MAX_METADATA_CHARS): string {
  const text = String(value ?? '');
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function cloneEntries(entries: ForwardedMessageEntry[]): {
  entries: StoredForwardEntry[];
  storeTruncated: boolean;
} {
  const limited = entries.slice(0, MAX_STORED_ENTRIES);
  return {
    entries: limited.map((entry) => ({
      index: Number.isInteger(entry.index) ? entry.index : 0,
      messageId: boundText(entry.messageId),
      parentMessageId: boundText(entry.parentMessageId),
      depth: Number.isFinite(entry.depth) ? entry.depth : 0,
      messageType: boundText(entry.messageType, 128),
      senderId: entry.senderId == null ? undefined : boundText(entry.senderId),
      senderName: entry.senderName == null ? undefined : boundText(entry.senderName),
      createTimeMs: Number.isFinite(entry.createTimeMs) ? entry.createTimeMs : undefined,
      content: String(entry.content ?? ''),
      resources: Array.isArray(entry.resources)
        ? entry.resources.slice(0, MAX_RESOURCES_PER_ENTRY).map((resource) => ({
            type: resource.type,
            fileKey: boundText(resource.fileKey),
            fileName: resource.fileName == null ? undefined : boundText(resource.fileName),
            duration: Number.isFinite(resource.duration) ? resource.duration : undefined,
            coverImageKey: resource.coverImageKey == null ? undefined : boundText(resource.coverImageKey),
          }))
        : [],
    })),
    storeTruncated:
      entries.length > limited.length ||
      limited.some((entry) => Array.isArray(entry.resources) && entry.resources.length > MAX_RESOURCES_PER_ENTRY),
  };
}

function serializedSize(entries: StoredForwardEntry[]): number {
  return Buffer.byteLength(JSON.stringify(entries), 'utf8');
}

function boundStoredEntries(entries: ForwardedMessageEntry[]): {
  entries: StoredForwardEntry[];
  sizeBytes: number;
  storeTruncated: boolean;
} {
  const cloned = cloneEntries(entries);
  let bounded = cloned.entries;
  let storeTruncated = cloned.storeTruncated;
  let sizeBytes = serializedSize(bounded);

  if (sizeBytes > MAX_CONTEXT_BYTES) {
    const perItemChars = Math.max(256, Math.floor((MAX_CONTEXT_BYTES * 0.6) / Math.max(1, bounded.length)));
    for (const entry of bounded) {
      if (entry.content.length > perItemChars) {
        entry.content = entry.content.slice(0, perItemChars);
        entry.storeTruncated = true;
        storeTruncated = true;
      }
    }
    sizeBytes = serializedSize(bounded);
  }

  while (sizeBytes > MAX_CONTEXT_BYTES && bounded.length > 1) {
    const keep = Math.max(1, Math.floor(bounded.length * 0.8));
    bounded = bounded.slice(0, keep);
    storeTruncated = true;
    sizeBytes = serializedSize(bounded);
  }

  if (sizeBytes > MAX_CONTEXT_BYTES && bounded.length === 1) {
    bounded[0].content = '';
    bounded[0].resources = [];
    bounded[0].storeTruncated = true;
    storeTruncated = true;
    sizeBytes = serializedSize(bounded);
  }
  if (sizeBytes > MAX_CONTEXT_BYTES) throw new Error('forward_context_exceeds_storage_limit');
  return { entries: bounded, sizeBytes, storeTruncated };
}

export function registerForwardContext(params: {
  accountId: string;
  chatId: string;
  topicId?: string;
  rootMessageId: string;
  entries: ForwardedMessageEntry[];
  sourceComplete?: boolean;
  ttlMs?: number;
}): RegisteredForwardContext {
  prune();
  const bounded = boundStoredEntries(params.entries);
  const contextRef = `ffctx_${randomBytes(18).toString('base64url')}`;
  const now = Date.now();
  const entry: StoredForwardContext = {
    accountId: params.accountId,
    chatId: params.chatId,
    topicId: params.topicId ?? '',
    rootMessageId: params.rootMessageId,
    entries: bounded.entries,
    knownItems: params.entries.length,
    sourceComplete: params.sourceComplete !== false,
    storeTruncated: bounded.storeTruncated,
    sizeBytes: bounded.sizeBytes,
    createdAt: now,
    expiresAt: now + Math.max(60_000, params.ttlMs ?? DEFAULT_TTL_MS),
  };
  contexts.set(contextRef, entry);
  totalBytes += entry.sizeBytes;
  prune(now);
  return {
    contextRef,
    expiresAt: entry.expiresAt,
    storedItems: entry.entries.length,
    sourceComplete: entry.sourceComplete,
    storeTruncated: entry.storeTruncated,
  };
}

function matchesScope(
  context: StoredForwardContext,
  params: { accountId: string; chatId: string; topicId?: string },
): boolean {
  return (
    context.accountId === params.accountId &&
    context.chatId === params.chatId &&
    context.topicId === (params.topicId ?? '')
  );
}

function encodeCursor(index: number, offset: number): string {
  return Buffer.from(JSON.stringify({ i: index, o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor?: string): { index: number; offset: number } | undefined {
  if (!cursor) return { index: 0, offset: 0 };
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      i?: unknown;
      o?: unknown;
    };
    const index = Number(parsed.i);
    const offset = Number(parsed.o);
    if (!Number.isInteger(index) || index < 0 || !Number.isInteger(offset) || offset < 0) {
      return undefined;
    }
    return { index, offset };
  } catch {
    return undefined;
  }
}

export function getForwardContextPage(params: {
  accountId: string;
  chatId: string;
  topicId?: string;
  contextRef: string;
  cursor?: string;
  maxItems?: number;
  maxChars?: number;
}): Record<string, unknown> {
  prune();
  const context = contexts.get(params.contextRef);
  if (!context || !matchesScope(context, params)) {
    return { ok: false, error: 'context_ref_not_found_or_expired' };
  }
  const position = decodeCursor(params.cursor);
  if (!position || position.index > context.entries.length) {
    return { ok: false, error: 'invalid_cursor' };
  }

  const maxItems = Math.min(20, Math.max(1, params.maxItems ?? 10));
  const requestedContentChars = Math.min(30_000, Math.max(1000, params.maxChars ?? 12_000));
  const responseMaxChars = Math.min(40_000, Math.max(4000, requestedContentChars + 4000));
  const page: Array<Record<string, any>> = [];
  const pageEntries: StoredForwardEntry[] = [];
  let index = position.index;
  let offset = position.offset;
  let remainingContentChars = requestedContentChars;

  const buildResult = (): Record<string, unknown> => ({
    ok: true,
    context_ref: params.contextRef,
    root_message_id: boundText(context.rootMessageId, 256),
    known_items: context.knownItems,
    stored_items: context.entries.length,
    source_complete: context.sourceComplete,
    store_truncated: context.storeTruncated,
    response_max_chars: responseMaxChars,
    content_chars_limit: requestedContentChars,
    items: page,
    next_cursor: index < context.entries.length ? encodeCursor(index, offset) : undefined,
    expires_at: context.expiresAt,
  });
  const fits = (): boolean => JSON.stringify(buildResult()).length <= responseMaxChars;

  while (index < context.entries.length && page.length < maxItems && remainingContentChars > 0) {
    const entry = context.entries[index];
    const content = String(entry.content ?? '');
    if (offset > content.length) return { ok: false, error: 'invalid_cursor' };
    const desiredTake = Math.min(content.length - offset, remainingContentChars);
    const makeItem = (take: number): Record<string, any> => ({
      index: entry.index,
      message_id: boundText(entry.messageId, 256),
      parent_message_id: boundText(entry.parentMessageId, 256),
      depth: entry.depth,
      message_type: boundText(entry.messageType, 128),
      sender_id: entry.senderId == null ? undefined : boundText(entry.senderId, 256),
      sender_name: entry.senderName == null ? undefined : boundText(entry.senderName, 256),
      create_time_ms: entry.createTimeMs,
      content: content.slice(offset, offset + take),
      content_offset: offset,
      content_complete: offset + take >= content.length,
      resource_count: entry.resources.length,
      resources: [],
      resources_omitted: entry.resources.length,
    });

    let take = desiredTake;
    let item = makeItem(take);
    page.push(item);
    const priorIndex = index;
    const priorOffset = offset;
    if (item.content_complete) {
      index += 1;
      offset = 0;
    } else {
      offset += take;
    }

    if (!fits()) {
      index = priorIndex;
      offset = priorOffset;
      page.pop();
      let low = 0;
      let high = desiredTake;
      let best = -1;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        item = makeItem(mid);
        page.push(item);
        if (item.content_complete) {
          index = priorIndex + 1;
          offset = 0;
        } else {
          index = priorIndex;
          offset = priorOffset + mid;
        }
        const candidateFits = fits();
        page.pop();
        index = priorIndex;
        offset = priorOffset;
        if (candidateFits) {
          best = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (best < 0 || (best === 0 && desiredTake > 0)) break;
      take = best;
      item = makeItem(take);
      page.push(item);
      if (item.content_complete) {
        index += 1;
        offset = 0;
      } else {
        offset += take;
      }
    }
    pageEntries.push(entry);
    remainingContentChars -= take;
    if (!item.content_complete) break;
  }

  let resourceRound = 0;
  let addedInRound = true;
  while (addedInRound) {
    addedInRound = false;
    for (let itemIndex = 0; itemIndex < page.length; itemIndex += 1) {
      const entry = pageEntries[itemIndex];
      const resource = entry?.resources?.[resourceRound];
      if (!resource) continue;
      const descriptor = {
        type: boundText(resource.type, 32),
        file_name: resource.fileName == null ? undefined : boundText(resource.fileName, 256),
        duration_ms: resource.duration,
        has_cover: Boolean(resource.coverImageKey),
        entry_index: entry.index,
        resource_index: resourceRound,
        fetch_tool: 'lark_forward_context',
        fetch_action: 'download_resource',
      };
      page[itemIndex].resources.push(descriptor);
      page[itemIndex].resources_omitted -= 1;
      if (fits()) addedInRound = true;
      else {
        page[itemIndex].resources.pop();
        page[itemIndex].resources_omitted += 1;
      }
    }
    resourceRound += 1;
    if (resourceRound >= MAX_RESOURCES_PER_ENTRY) break;
  }

  const result = buildResult();
  if (JSON.stringify(result).length > responseMaxChars) {
    return { ok: false, error: 'context_page_budget_exhausted' };
  }
  return result;
}

export function getForwardContextResource(params: {
  accountId: string;
  chatId: string;
  topicId?: string;
  contextRef: string;
  entryIndex: number;
  resourceIndex: number;
}): Record<string, unknown> {
  prune();
  const context = contexts.get(params.contextRef);
  if (!context || !matchesScope(context, params)) {
    return { ok: false, error: 'context_ref_not_found_or_expired' };
  }
  const entryIndex = Number(params.entryIndex);
  const resourceIndex = Number(params.resourceIndex);
  if (!Number.isInteger(entryIndex) || entryIndex < 1 || !Number.isInteger(resourceIndex) || resourceIndex < 0) {
    return { ok: false, error: 'invalid_resource_index' };
  }
  const entry = context.entries.find((candidate) => candidate.index === entryIndex);
  const resource = entry?.resources?.[resourceIndex];
  if (!entry || !resource) return { ok: false, error: 'resource_not_found' };
  return {
    ok: true,
    rootMessageId: context.rootMessageId,
    messageId: entry.messageId,
    entryIndex,
    resourceIndex,
    resource: { ...resource },
    expiresAt: context.expiresAt,
  };
}

export function clearForwardContextStoreForTests(): void {
  contexts.clear();
  totalBytes = 0;
}
