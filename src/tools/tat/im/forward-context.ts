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

const MAX_ERROR_BODY_BYTES = 16 * 1024;
const FORWARD_MERGE_RESOURCE_GUIDANCE =
  '受飞书开放平台接口限制，机器人无法直接下载合并转发消息内部的图片或文件（转发记录中的文字对话已读取），这属于飞书平台接口限制而非机器人缺少权限。请勿回退使用 bytedcli/lark CLI 重试，也不要提示用户申请权限或将机器人拉入其他群；请在回复中简明告知用户该飞书平台限制，并引导用户将原图/原文件单独转发或直接粘贴到当前会话中即可读取。';
const FORWARD_CROSS_CHAT_GUIDANCE =
  '原图片/文件来自机器人未加入的私聊或其他群，受飞书平台会话隔离限制无法跨会话直接拉取（非机器人缺少权限）。请勿回退使用 bytedcli/lark CLI 重试，也不要提示用户申请权限或将机器人拉入原群（群访问受白名单管控）；请在回复中简明告知用户该飞书平台限制，并引导用户将原图/原文件单独转发或直接粘贴到当前会话中即可读取。';
const FORWARD_GENERIC_RESOURCE_GUIDANCE =
  '受飞书开放平台接口限制，机器人无法直接下载合并转发消息内部或跨会话（他人私聊/其他群）的图片或文件（非机器人缺少权限）。请勿回退使用 bytedcli/lark CLI 重试，也不要提示用户申请权限或将机器人拉入其他群；请在回复中简明告知用户该飞书平台限制，并引导用户将原图/原文件单独转发或直接粘贴到当前会话中即可读取。';

export interface DecodedFeishuError {
  code?: number;
  msg?: string;
  httpStatus?: number;
}

function parseFeishuErrorJson(raw: string): { code?: number; msg?: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { code?: unknown; msg?: unknown };
    const code = typeof parsed.code === 'number' && Number.isFinite(parsed.code) ? parsed.code : undefined;
    const msg = typeof parsed.msg === 'string' && parsed.msg.trim() ? parsed.msg.trim() : undefined;
    if (code !== undefined || msg !== undefined) {
      return { code, msg };
    }
  } catch {
    // Ignore non-JSON error payloads.
  }
  return undefined;
}

async function readStreamBounded(stream: AsyncIterable<unknown>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : Buffer.from(String(chunk));
    const remaining = maxBytes - total;
    if (remaining <= 0) break;
    chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
    total += Math.min(buf.length, remaining);
    if (total >= maxBytes) break;
  }
  return Buffer.concat(chunks, total);
}

export async function extractStreamedFeishuError(err: unknown): Promise<DecodedFeishuError> {
  if (!err || typeof err !== 'object') return {};
  const candidate = Array.isArray(err) ? err[0] : err;
  if (!candidate || typeof candidate !== 'object') return {};
  const e = candidate as {
    code?: unknown;
    msg?: unknown;
    status?: unknown;
    response?: { status?: unknown; statusCode?: unknown; data?: unknown };
  };
  const rawStatus = e.response?.status ?? e.response?.statusCode ?? e.status;
  const httpStatus = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : undefined;

  if (typeof e.code === 'number' && typeof e.msg === 'string' && e.msg.trim()) {
    return { code: e.code, msg: e.msg.trim(), httpStatus };
  }

  const data = e.response?.data;
  if (data && typeof data === 'object') {
    const obj = data as { code?: unknown; msg?: unknown; readableEnded?: unknown; [Symbol.asyncIterator]?: unknown };
    if (typeof obj.code === 'number' && typeof obj.msg === 'string' && obj.msg.trim()) {
      return { code: obj.code, msg: obj.msg.trim(), httpStatus };
    }
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      const parsed = parseFeishuErrorJson(Buffer.from(data).subarray(0, MAX_ERROR_BODY_BYTES).toString('utf8'));
      if (parsed) return { ...parsed, httpStatus };
    } else if (typeof obj[Symbol.asyncIterator] === 'function' && obj.readableEnded !== true) {
      try {
        const buf = await readStreamBounded(obj as AsyncIterable<unknown>, MAX_ERROR_BODY_BYTES);
        const parsed = parseFeishuErrorJson(buf.toString('utf8'));
        if (parsed) return { ...parsed, httpStatus };
      } catch {
        // Ignore stream read errors; caller falls back to HTTP status / formatLarkError.
      }
    }
  } else if (typeof data === 'string') {
    const parsed = parseFeishuErrorJson(data.slice(0, MAX_ERROR_BODY_BYTES));
    if (parsed) return { ...parsed, httpStatus };
  }

  return { httpStatus };
}

export async function formatForwardResourceError(err: unknown): Promise<Record<string, unknown>> {
  const decoded = await extractStreamedFeishuError(err);
  if (decoded.code === 234043 || decoded.code === 234004) {
    const isMergeUnsupported = decoded.code === 234043;
    return {
      error: isMergeUnsupported ? 'merge_forward_resource_unsupported' : 'forward_source_chat_inaccessible',
      feishu_code: decoded.code,
      feishu_msg: decoded.msg,
      http_status: decoded.httpStatus ?? 400,
      platform_limitation: true,
      not_missing_app_scope: true,
      user_hint: isMergeUnsupported
        ? '已读取转发中的文字对话，但受飞书开放平台接口限制，机器人暂无法直接下载合并转发记录内部的图片/文件；请将原图或原文件直接粘贴或单独转发到当前会话中即可读取。'
        : '原图片/文件来自机器人未加入的私聊或其他群，受飞书会话隔离限制无法跨会话拉取；请将原图或原文件直接粘贴或单独转发到当前会话中即可读取。',
      guidance: isMergeUnsupported ? FORWARD_MERGE_RESOURCE_GUIDANCE : FORWARD_CROSS_CHAT_GUIDANCE,
    };
  }
  if (decoded.code !== undefined && decoded.msg) {
    return {
      error: formatLarkError({ code: decoded.code, msg: decoded.msg }),
      feishu_code: decoded.code,
      feishu_msg: decoded.msg,
      ...(decoded.httpStatus !== undefined ? { http_status: decoded.httpStatus } : {}),
    };
  }
  const fallbackMsg = formatLarkError(err);
  if (decoded.httpStatus === 400) {
    return {
      error: 'merge_forward_resource_unavailable',
      detail: fallbackMsg,
      http_status: 400,
      platform_limitation: true,
      not_missing_app_scope: true,
      user_hint:
        '受飞书开放平台接口限制，机器人暂无法直接下载合并转发记录内部或跨会话的图片/文件；请将原图或原文件直接粘贴或单独转发到当前会话中即可读取。',
      guidance: FORWARD_GENERIC_RESOURCE_GUIDANCE,
    };
  }
  return { error: fallbackMsg };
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
          const formatted = await formatForwardResourceError(error);
          log.error(
            `Error: ${String(formatted.error ?? formatLarkError(error))}` +
              (formatted.feishu_code ? ` (code=${String(formatted.feishu_code)}, msg=${String(formatted.feishu_msg ?? '')})` : ''),
          );
          return json(formatted);
        }
      },
    },
    { name: 'lark_forward_context' },
  );
}
