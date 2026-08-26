/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * I/O adapters for inbound message parsing.
 */

import type { LarkClient as LarkClientType } from '../../core/lark-client';
import type { LarkAccount } from '../../core/types';
import { larkLogger } from '../../core/lark-logger';
import { createBatchResolveNames } from './user-name-cache';

const log = larkLogger('inbound/parse-io');

export interface ApiMessageItem {
  message_id?: string;
  msg_type?: string;
  body?: { content?: string };
  sender?: { id?: string; id_type?: string; sender_type?: string };
  [key: string]: unknown;
}

export interface FetchedCardMessage {
  content?: string;
  senderAppId?: string;
}

export async function fetchCardMessage(
  messageId: string,
  larkClient: LarkClientType,
): Promise<FetchedCardMessage | undefined> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await (larkClient.sdk as any).request({
      method: 'GET',
      url: `/open-apis/im/v1/messages/${messageId}`,
      params: {
        user_id_type: 'open_id',
        card_msg_content_type: 'raw_card_content',
      },
    });
    const item = response?.data?.items?.[0] as ApiMessageItem | undefined;
    if (!item) return undefined;
    return {
      content: item.body?.content,
      senderAppId: item.sender?.id_type === 'app_id' ? item.sender.id : undefined,
    };
  } catch (err) {
    log.warn(`fetchCardContent failed for ${messageId}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

export async function fetchCardContent(messageId: string, larkClient: LarkClientType): Promise<string | undefined> {
  return (await fetchCardMessage(messageId, larkClient))?.content;
}

export function createFetchSubMessages(
  larkClient: LarkClientType,
  onIncomplete?: (messageId: string) => void,
): (msgId: string) => Promise<ApiMessageItem[]> {
  return async (msgId) => {
    const allItems: ApiMessageItem[] = [];
    let pageToken: string | undefined;
    const seenPageTokens = new Set<string>();
    const maxPages = 100;
    const markIncomplete = (reason: string, error?: unknown): void => {
      onIncomplete?.(msgId);
      const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : '';
      log.warn(`merge_forward pagination incomplete (${reason}) for ${msgId}${detail}`);
    };

    for (let page = 0; page < maxPages; page += 1) {
      let response: any;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        response = await (larkClient.sdk as any).request({
          method: 'GET',
          url: `/open-apis/im/v1/messages/${msgId}`,
          params: {
            user_id_type: 'open_id',
            card_msg_content_type: 'raw_card_content',
            page_size: 50,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
      } catch (error) {
        if (page === 0) throw error;
        markIncomplete('later-page request failed', error);
        return allItems;
      }

      if (response?.code !== 0) {
        const error = new Error(`API error: code=${response?.code} msg=${response?.msg}`);
        if (page === 0) throw error;
        markIncomplete('later-page API error', error);
        return allItems;
      }

      allItems.push(...((response?.data?.items ?? []) as ApiMessageItem[]));
      if (response?.data?.has_more !== true) return allItems;

      const nextPageToken = response?.data?.page_token as string | undefined;
      if (!nextPageToken) {
        markIncomplete('has_more without page_token');
        return allItems;
      }
      if (nextPageToken === pageToken || seenPageTokens.has(nextPageToken)) {
        markIncomplete('repeated page_token');
        return allItems;
      }
      seenPageTokens.add(nextPageToken);
      pageToken = nextPageToken;
    }

    markIncomplete(`pagination capped at ${maxPages} pages`);
    return allItems;
  };
}

export function createParseResolveNames(account: LarkAccount): (openIds: string[]) => Promise<void> {
  return createBatchResolveNames(account, (...args: unknown[]) => log.info(args.map(String).join(' ')));
}
