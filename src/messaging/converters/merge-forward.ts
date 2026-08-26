/**
 * Converter for merge_forward messages with defensive tree reconstruction and
 * structured child metadata for bounded retrieval.
 */

import { larkLogger } from '../../core/lark-logger';
import type { ApiMessageItem, ContentConverterFn, ConvertContext, ForwardedMessageEntry } from './types';
import type { ResourceDescriptor } from '../types';
import { buildConvertContextFromItem } from './content-converter-helpers';

const log = larkLogger('converters/merge-forward');
const MAX_FORWARD_DEPTH = 100;

interface ExpansionState {
  visitedItems: Set<ApiMessageItem>;
  activeContainers: Set<string>;
  itemOrdinals: Map<ApiMessageItem, number>;
  sourceComplete: boolean;
}

interface FormattedTree {
  parts: string[];
  entries: ForwardedMessageEntry[];
}

export const convertMergeForward: ContentConverterFn = async (_raw, ctx) => {
  const { accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertMessageContent } = ctx;
  if (!fetchSubMessages) {
    return {
      content: '<forwarded_messages/>',
      resources: [],
      forwardedEntries: [],
      forwardSourceComplete: false,
    };
  }
  const expanded = await expand(
    accountId,
    messageId,
    resolveUserName,
    batchResolveNames,
    fetchSubMessages,
    convertMessageContent,
  );
  return {
    content: expanded.content,
    resources: [],
    forwardedEntries: expanded.entries,
    forwardSourceComplete: expanded.sourceComplete,
  };
};

async function expand(
  accountId: string | undefined,
  messageId: string,
  resolveUserName?: (openId: string) => string | undefined,
  batchResolveNames?: (openIds: string[]) => Promise<void>,
  fetchSubMessages?: (messageId: string) => Promise<ApiMessageItem[]>,
  convertContent?: ConvertContext['convertMessageContent'],
): Promise<{ content: string; entries: ForwardedMessageEntry[]; sourceComplete: boolean }> {
  let items: ApiMessageItem[];
  try {
    items = await fetchSubMessages!(messageId);
  } catch (error) {
    log.error('fetch sub-messages failed', {
      messageId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  if (items.length === 0) {
    return { content: '<forwarded_messages/>', entries: [], sourceComplete: true };
  }

  const childrenMap = buildChildrenMap(items, messageId);
  const senderIds = collectSenderIds(items, messageId);
  if (senderIds.length > 0 && batchResolveNames) {
    try {
      await batchResolveNames(senderIds);
    } catch (error) {
      log.debug('batchResolveNames failed (best-effort)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const processableItems = items.filter((item) => !isRootContainer(item, messageId));
  const state: ExpansionState = {
    visitedItems: new Set(),
    activeContainers: new Set([messageId]),
    itemOrdinals: new Map(processableItems.map((item, index) => [item, index + 1])),
    sourceComplete: true,
  };
  const root = await formatSubTree(messageId, childrenMap, accountId, resolveUserName, convertContent, state, 0);
  const parts = [...root.parts];
  const entries = [...root.entries];

  for (const item of processableItems) {
    if (state.visitedItems.has(item)) continue;
    state.sourceComplete = false;
    const detached = await formatItem(
      item,
      item.upper_message_id ?? messageId,
      childrenMap,
      accountId,
      resolveUserName,
      convertContent,
      state,
      0,
    );
    if (detached.part) parts.push(`[detached/orphan component]\n${detached.part}`);
    entries.push(...detached.entries);
  }

  return {
    content:
      parts.length > 0 ? `<forwarded_messages>\n${parts.join('\n')}\n</forwarded_messages>` : '<forwarded_messages/>',
    entries: entries.map((entry, index) => ({ ...entry, index: index + 1 })),
    sourceComplete: state.sourceComplete,
  };
}

function isRootContainer(item: ApiMessageItem, rootMessageId: string): boolean {
  return item.message_id === rootMessageId && !item.upper_message_id;
}

function buildChildrenMap(items: ApiMessageItem[], rootMessageId: string): Map<string, ApiMessageItem[]> {
  const map = new Map<string, ApiMessageItem[]>();
  for (const item of items) {
    if (isRootContainer(item, rootMessageId)) continue;
    const parentId = item.upper_message_id ?? rootMessageId;
    const children = map.get(parentId) ?? [];
    if (!map.has(parentId)) map.set(parentId, children);
    children.push(item);
  }
  for (const children of map.values()) {
    children.sort((a, b) => parseInt(String(a.create_time ?? '0'), 10) - parseInt(String(b.create_time ?? '0'), 10));
  }
  return map;
}

function collectSenderIds(items: ApiMessageItem[], rootMessageId: string): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (isRootContainer(item, rootMessageId)) continue;
    if (item.sender?.sender_type === 'user' && item.sender.id) ids.add(item.sender.id);
  }
  return [...ids];
}

async function formatSubTree(
  parentId: string,
  childrenMap: Map<string, ApiMessageItem[]>,
  accountId: string | undefined,
  resolveUserName: ((openId: string) => string | undefined) | undefined,
  convertContent: ConvertContext['convertMessageContent'] | undefined,
  state: ExpansionState,
  depth: number,
): Promise<FormattedTree> {
  const children = childrenMap.get(parentId);
  if (!children?.length) return { parts: [], entries: [] };
  const parts: string[] = [];
  const entries: ForwardedMessageEntry[] = [];
  for (const item of children) {
    const formatted = await formatItem(
      item,
      parentId,
      childrenMap,
      accountId,
      resolveUserName,
      convertContent,
      state,
      depth,
    );
    if (formatted.part) parts.push(formatted.part);
    entries.push(...formatted.entries);
  }
  return { parts, entries };
}

async function formatItem(
  item: ApiMessageItem,
  parentId: string,
  childrenMap: Map<string, ApiMessageItem[]>,
  accountId: string | undefined,
  resolveUserName: ((openId: string) => string | undefined) | undefined,
  convertContent: ConvertContext['convertMessageContent'] | undefined,
  state: ExpansionState,
  depth: number,
): Promise<{ part: string; entries: ForwardedMessageEntry[] }> {
  if (state.visitedItems.has(item)) {
    state.sourceComplete = false;
    return { part: '[duplicate/cycle reference omitted]', entries: [] };
  }
  state.visitedItems.add(item);

  const ordinal = state.itemOrdinals.get(item) ?? 0;
  const msgType = String(item.msg_type ?? 'text');
  const senderId = String(item.sender?.id ?? 'unknown');
  const displayName = resolveUserName?.(senderId) ?? senderId;
  const parsedCreateTime = item.create_time ? parseInt(String(item.create_time), 10) : undefined;
  const createTime = parsedCreateTime && Number.isFinite(parsedCreateTime) ? parsedCreateTime : undefined;
  const timestamp = createTime ? formatTimestamp(createTime) : 'unknown';
  const messageId = item.message_id ? String(item.message_id) : `${parentId}:missing-${ordinal}`;
  const baseEntry = {
    index: 0,
    messageId,
    parentMessageId: parentId,
    depth,
    messageType: msgType,
    senderId,
    senderName: displayName,
    createTimeMs: createTime,
  };

  try {
    let content: string;
    let resources: ResourceDescriptor[] = [];
    const entries: ForwardedMessageEntry[] = [];

    if (msgType === 'merge_forward') {
      if (!item.message_id || depth >= MAX_FORWARD_DEPTH || state.activeContainers.has(messageId)) {
        state.sourceComplete = false;
        const reason = !item.message_id
          ? 'missing container id'
          : depth >= MAX_FORWARD_DEPTH
            ? 'depth limit'
            : 'cycle detected';
        content = `[nested merge_forward unavailable: ${reason}]`;
        entries.push({ ...baseEntry, content, resources: [] });
      } else {
        state.activeContainers.add(messageId);
        let nested: FormattedTree;
        try {
          nested = await formatSubTree(
            messageId,
            childrenMap,
            accountId,
            resolveUserName,
            convertContent,
            state,
            depth + 1,
          );
        } finally {
          state.activeContainers.delete(messageId);
        }
        content =
          nested.parts.length > 0
            ? `<forwarded_messages>\n${nested.parts.join('\n')}\n</forwarded_messages>`
            : '<forwarded_messages/>';
        entries.push({
          ...baseEntry,
          content: `[nested merge_forward: ${nested.entries.length} items]`,
          resources: [],
        });
        entries.push(...nested.entries);
      }
    } else {
      const rawContent = item.body?.content ?? '{}';
      const subCtx: ConvertContext = {
        ...buildConvertContextFromItem(item, parentId, accountId),
        accountId,
        resolveUserName,
        convertMessageContent: convertContent,
      };
      const converted = convertContent
        ? await convertContent(rawContent, msgType, subCtx)
        : { content: rawContent, resources: [] };
      if (converted.forwardSourceComplete === false) state.sourceComplete = false;
      content = String(converted.content ?? '');
      resources = converted.resources ?? [];
      entries.push({ ...baseEntry, content, resources });
    }

    return {
      part: `[${timestamp}] ${displayName}:\n${indentLines(content, '    ')}`,
      entries,
    };
  } catch (error) {
    state.sourceComplete = false;
    log.warn('failed to convert sub-message', {
      messageId: item.message_id,
      msgType,
      error: error instanceof Error ? error.message : String(error),
    });
    const content = '[forwarded item unavailable: conversion failed]';
    return {
      part: `[${timestamp}] ${displayName}:\n${indentLines(content, '    ')}`,
      entries: [{ ...baseEntry, content, resources: [] }],
    };
  }
}

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const utcMs = date.getTime() + date.getTimezoneOffset() * 60_000;
  const bjDate = new Date(utcMs + 8 * 3600_000);
  const y = bjDate.getFullYear();
  const mo = String(bjDate.getMonth() + 1).padStart(2, '0');
  const d = String(bjDate.getDate()).padStart(2, '0');
  const h = String(bjDate.getHours()).padStart(2, '0');
  const mi = String(bjDate.getMinutes()).padStart(2, '0');
  const s = String(bjDate.getSeconds()).padStart(2, '0');
  return `${y}-${mo}-${d}T${h}:${mi}:${s}+08:00`;
}

function indentLines(text: string, indent: string): string {
  return text
    .split('\n')
    .map((line) => `${indent}${line}`)
    .join('\n');
}
