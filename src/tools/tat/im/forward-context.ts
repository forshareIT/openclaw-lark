/**
 * Read-only merged-forward context tool. It accepts only opaque references
 * issued by inbound enrichment; arbitrary Feishu message/file IDs are never
 * accepted as tool parameters.
 */

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@sinclair/typebox';
import type { OpenClawPluginApi } from '../../../core/sdk-compat';
import { buildRandomTempFilePath } from 'openclaw/plugin-sdk/temp-path';
import { getTicket } from '../../../core/lark-ticket';
import { getLarkAccount } from '../../../core/accounts';
import { LarkClient, getResolvedConfig } from '../../../core/lark-client';
import { StringEnum, createToolContext, formatLarkError, json, registerTool } from '../../oapi/helpers';
import { getForwardContextPage, getForwardContextResource } from '../../../messaging/shared/forward-context-store';

const LarkForwardContextSchema = Type.Object({
  action: StringEnum(['page', 'download_resource'], {
    description:
      'page：分页读取完整转发文本/结构；download_resource：按上下文内的 entry/resource 序号下载图片、文件、音视频。',
  }),
  context_ref: Type.String({
    description: '上下文 manifest 提供的 ffctx_... 不透明引用。不能使用消息 ID 代替。',
  }),
  cursor: Type.Optional(Type.String({ description: 'page 上一次返回的 next_cursor；首次读取省略。' })),
  max_items: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  max_chars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000 })),
  entry_index: Type.Optional(Type.Integer({ minimum: 1 })),
  resource_index: Type.Optional(Type.Integer({ minimum: 0 })),
  resource_variant: Type.Optional(StringEnum(['content', 'cover'])),
});

interface ForwardContextParams {
  action: 'page' | 'download_resource';
  context_ref: string;
  cursor?: string;
  max_items?: number;
  max_chars?: number;
  entry_index?: number;
  resource_index?: number;
  resource_variant?: 'content' | 'cover';
}

interface ExtractedBuffer {
  buffer?: Buffer;
  tooLarge?: boolean;
  sizeBytes?: number;
  contentType?: string;
}

async function extractBuffer(res: any, maxBytes: number): Promise<ExtractedBuffer> {
  const contentType = res?.headers?.['content-type'] ?? res?.headers?.get?.('content-type') ?? '';
  const rawContentLength = res?.headers?.['content-length'] ?? res?.headers?.get?.('content-length');
  const declaredLength = Number(rawContentLength);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { tooLarge: true, sizeBytes: declaredLength, contentType };
  }
  if (typeof res?.getReadableStream === 'function') {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of res.getReadableStream()) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) return { tooLarge: true, sizeBytes: totalBytes, contentType };
      chunks.push(buffer);
    }
    return { buffer: Buffer.concat(chunks, totalBytes), contentType };
  }
  const buffer = Buffer.isBuffer(res) ? res : Buffer.isBuffer(res?.data) ? res.data : undefined;
  if (!buffer) throw new Error('unable_to_extract_binary_resource');
  if (buffer.length > maxBytes) return { tooLarge: true, sizeBytes: buffer.length, contentType };
  return { buffer, contentType };
}

function safeExtension(fileName?: string, contentType?: string): string | undefined {
  const fromName = fileName ? path.extname(fileName) : '';
  if (/^\.[A-Za-z0-9]{1,10}$/.test(fromName)) return fromName.toLowerCase();
  const mime = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'application/pdf': '.pdf',
  }[mime];
}

async function saveResource(buffer: Buffer, fileName?: string, contentType?: string): Promise<string> {
  const filePath = buildRandomTempFilePath({
    prefix: 'lark-forward-resource',
    extension: safeExtension(fileName, contentType),
  });
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  await fsPromises.writeFile(filePath, buffer);
  return filePath;
}

export function registerLarkForwardContextTool(api: OpenClawPluginApi): boolean {
  if (!api.config) return false;
  const { log } = createToolContext(api, 'lark_forward_context');
  return registerTool(
    api,
    {
      name: 'lark_forward_context',
      label: 'Lark: Forwarded Context (Read Only)',
      description:
        '读取当前飞书会话通过 context_ref 暴露的合并转发上下文。' +
        '可分页取得未内联的完整文本、消息层级、链接和资源元信息，也可按 entry_index/resource_index 下载资源。' +
        '本工具只接受上下文生成的随机引用，不接受任意 message_id/file_key；引用只能在生成它的账号、群聊和话题内使用。',
      parameters: LarkForwardContextSchema,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as ForwardContextParams;
        try {
          const ticket = getTicket();
          if (!ticket?.accountId || !ticket.chatId) {
            return json({ error: 'context_ref_not_found_or_expired' });
          }
          const liveConfig = getResolvedConfig(api.config!);
          const account = getLarkAccount(liveConfig, ticket.accountId);
          if (!account.enabled || !account.configured || account.accountId !== ticket.accountId) {
            return json({ error: 'context_ref_not_found_or_expired' });
          }
          const scope = {
            accountId: ticket.accountId,
            chatId: ticket.chatId,
            topicId: ticket.threadId,
          };
          if (params.action === 'page') {
            return json(
              getForwardContextPage({
                ...scope,
                contextRef: params.context_ref,
                cursor: params.cursor,
                maxItems: params.max_items,
                maxChars: params.max_chars,
              }),
            );
          }
          if (!Number.isInteger(params.entry_index) || !Number.isInteger(params.resource_index)) {
            return json({ error: 'entry_index_and_resource_index_are_required' });
          }
          const resolved = getForwardContextResource({
            ...scope,
            contextRef: params.context_ref,
            entryIndex: params.entry_index!,
            resourceIndex: params.resource_index!,
          }) as any;
          if (resolved.ok !== true) return json(resolved);

          const resource = resolved.resource as {
            type: string;
            fileKey?: string;
            coverImageKey?: string;
            fileName?: string;
          };
          const useCover = params.resource_variant === 'cover';
          const fileKey = useCover ? resource.coverImageKey : resource.fileKey;
          if (!fileKey) {
            return json({ error: useCover ? 'cover_not_available' : 'resource_key_not_available' });
          }
          const apiType = useCover || resource.type === 'image' || resource.type === 'sticker' ? 'image' : 'file';
          const client = LarkClient.fromAccount(account).sdk;
          const response = await client.im.messageResource.get({
            path: { message_id: resolved.messageId, file_key: fileKey },
            params: { type: apiType },
          });
          const maxBytes = (account.config?.mediaMaxMb ?? 30) * 1024 * 1024;
          const extracted = await extractBuffer(response, maxBytes);
          if (extracted.tooLarge) {
            return json({
              error: 'resource_exceeds_media_limit',
              size_bytes: extracted.sizeBytes,
              max_bytes: maxBytes,
            });
          }
          const buffer = extracted.buffer!;
          const savedPath = await saveResource(buffer, useCover ? undefined : resource.fileName, extracted.contentType);
          log.info(
            `downloaded context resource entry=${params.entry_index} resource=${params.resource_index} bytes=${buffer.length}`,
          );
          return json({
            context_ref: params.context_ref,
            entry_index: params.entry_index,
            resource_index: params.resource_index,
            resource_variant: params.resource_variant ?? 'content',
            resource_type: resource.type,
            size_bytes: buffer.length,
            content_type: extracted.contentType,
            saved_path: savedPath,
          });
        } catch (error) {
          log.error(`Error: ${formatLarkError(error)}`);
          return json({ error: formatLarkError(error) });
        }
      },
    },
    { name: 'lark_forward_context' },
  );
}
