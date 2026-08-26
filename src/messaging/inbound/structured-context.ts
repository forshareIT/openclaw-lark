import { createHash } from 'node:crypto';
import { getMessageFeishu } from '../outbound/fetch';
import { registerForwardContext } from '../shared/forward-context-store';

export function boundCombinedStructuredContexts(
  contexts: Array<Record<string, any>>,
  maxChars: number,
): Array<Record<string, any>> {
  if (JSON.stringify(contexts).length <= maxChars) return contexts;
  const compacted = JSON.parse(JSON.stringify(contexts));
  for (const context of compacted) {
    if (context?.type === 'chat_window' && Array.isArray(context.payload?.messages)) {
      context.payload.messages = context.payload.messages.slice(0, 1);
    }
    if (context?.type === 'feishu_merge_forward_manifest' && context.payload) {
      const inlineCount = Number(context.payload.inline_messages ?? 0);
      const manifestCount = Array.isArray(context.payload.items) ? context.payload.items.length : 0;
      context.payload.inline_messages = 0;
      context.payload.inline_messages_omitted = Number(context.payload.inline_messages_omitted ?? 0) + inlineCount;
      context.payload.manifest_items = 0;
      context.payload.manifest_items_omitted = Number(context.payload.manifest_items_omitted ?? 0) + manifestCount;
      context.payload.items = [];
      context.payload.preview_bounded = true;
      context.payload.structured_payload_compacted = true;
      context.payload.resource_metadata_omitted = true;
      context.payload.link_metadata_omitted = true;
    }
  }
  if (JSON.stringify(compacted).length <= maxChars) return compacted;
  const manifests = compacted
    .filter((context: any) => context?.type === 'feishu_merge_forward_manifest')
    .map((context: any) => ({
      schema: context.payload?.schema,
      root_message_id: context.payload?.root_message_id,
      known_items: context.payload?.known_items,
      source_complete: context.payload?.source_complete,
      manifest_sha256: context.payload?.manifest_sha256,
      context_ref: context.payload?.context_ref,
      retrieval_tool: context.payload?.retrieval_tool,
      retrieval_expires_at: context.payload?.retrieval_expires_at,
    }));
  return [
    {
      label: 'Feishu bounded quoted/current context bundle',
      source: 'feishu',
      type: 'feishu_context_bundle_manifest',
      payload: {
        schema: 'feishu.context_bundle.v1',
        structured_budget_chars: maxChars,
        structured_payload_compacted: true,
        contexts: manifests,
      },
    },
  ];
}

const FALLBACK_REPLY_CONTEXT_CONFIG = Object.freeze({
  enabled: true,
  maxChars: 5000,
  perMessageMaxChars: 1800,
  structuredMaxChars: 16000,
  maxItems: 50,
  structuredForward: true,
  retrieval: 'on-truncation',
});
const MAX_STRUCTURED_ID_CHARS = 256;
const MAX_STRUCTURED_NAME_CHARS = 256;
const MAX_STRUCTURED_URL_CHARS = 512;
const MAX_LINKS_PER_ITEM = 8;
const MAX_RESOURCES_PER_ITEM = 8;
const MAX_LINK_SCAN_CHARS = 200000;
function legacyQuotedBody(messageId: any, quotedMsg: any) {
  const prefix = `[message_id=${messageId}]`;
  return quotedMsg.senderName
    ? `${prefix} ${quotedMsg.senderName}: ${quotedMsg.content}`
    : `${prefix} ${quotedMsg.content}`;
}
function allocatePreviewBudgets(entries: any, maxChars: any, perMessageMaxChars: any) {
  if (entries.length === 0) return [];
  const caps = entries.map((entry: any) => Math.min(String(entry.content ?? '').length, perMessageMaxChars));
  const evenShare = Math.floor(maxChars / entries.length);
  const budgets = caps.map((cap: any) => Math.min(cap, evenShare));
  let remaining = Math.max(0, maxChars - budgets.reduce((sum: any, value: any) => sum + value, 0));
  while (remaining > 0) {
    let progressed = false;
    for (let i = 0; i < budgets.length && remaining > 0; i += 1) {
      const add = Math.min(caps[i] - budgets[i], remaining);
      if (add <= 0) continue;
      budgets[i] += add;
      remaining -= add;
      progressed = true;
    }
    if (!progressed) break;
  }
  return budgets;
}
function previewText(content: any, budget: any) {
  const value = String(content ?? '');
  if (value.length <= budget) return { value, truncated: false };
  if (budget <= 0) return { value: '', truncated: true };
  const marker = '\n…[content omitted; use context_ref to retrieve]…\n';
  if (budget <= marker.length + 20) {
    return { value: value.slice(0, budget), truncated: true };
  }
  const available = budget - marker.length;
  const headChars = Math.ceil(available * 0.7);
  const tailChars = available - headChars;
  return {
    value: `${value.slice(0, headChars)}${marker}${value.slice(value.length - tailChars)}`,
    truncated: true,
  };
}
function boundedString(value: any, maxChars: any = MAX_STRUCTURED_ID_CHARS) {
  if (value == null) return undefined;
  const text = String(value);
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}
function classifyLink(url: any) {
  const lower = url.toLowerCase();
  if (/\/(?:docx?|docs?)\//.test(lower)) return 'doc';
  if (/\/(?:sheets?|spreadsheet)\//.test(lower)) return 'sheet';
  if (/\/(?:base|bitable)\//.test(lower)) return 'bitable';
  if (/\/wiki\//.test(lower)) return 'wiki';
  if (/\.(?:mp4|mov|webm)(?:[?#]|$)/.test(lower)) return 'video';
  return 'url';
}
function extractLinks(content: any) {
  const fullValue = String(content ?? '');
  const value = fullValue.slice(0, MAX_LINK_SCAN_CHARS);
  const links: any = [];
  const seen = new Set();
  const append = (raw: any) => {
    const url = raw.replace(/[),.;!?]+$/g, '');
    if (!url || seen.has(url) || links.length >= MAX_LINKS_PER_ITEM) return;
    seen.add(url);
    links.push({ url: boundedString(url, MAX_STRUCTURED_URL_CHARS), kind: classifyLink(url) });
  };
  for (const match of value.matchAll(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) append(match[1]);
  for (const match of value.matchAll(/https?:\/\/[^\s<>"']+/g)) append(match[0]);
  return links;
}
function mapResources(entry: any) {
  const resources = Array.isArray(entry.resources) ? entry.resources : [];
  return resources.slice(0, MAX_RESOURCES_PER_ITEM).map((resource: any, resourceIndex: any) => ({
    type: boundedString(resource.type, 32),
    file_name: boundedString(resource.fileName, MAX_STRUCTURED_NAME_CHARS),
    duration_ms: resource.duration,
    has_cover: Boolean(resource.coverImageKey),
    entry_index: entry.index,
    resource_index: resourceIndex,
    fetch_tool: 'lark_forward_context',
    fetch_action: 'download_resource',
  }));
}
function contentSha256(content: any) {
  return createHash('sha256')
    .update(String(content ?? ''))
    .digest('hex');
}
function forwardManifestSha256(entries: any) {
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(String(entry.index ?? ''));
    hash.update('\u0000');
    hash.update(String(entry.messageId ?? ''));
    hash.update('\u0000');
    hash.update(String(entry.parentMessageId ?? ''));
    hash.update('\u0000');
    hash.update(String(entry.depth ?? ''));
    hash.update('\u0000');
    hash.update(String(entry.messageType ?? ''));
    hash.update('\u0000');
    hash.update(contentSha256(entry.content));
    for (const resource of Array.isArray(entry.resources) ? entry.resources : []) {
      hash.update('\u0000resource\u0000');
      hash.update(String(resource.type ?? ''));
      hash.update('\u0000');
      hash.update(String(resource.fileKey ?? ''));
      hash.update('\u0000');
      hash.update(String(resource.fileName ?? ''));
    }
  }
  return hash.digest('hex');
}
function serializedChars(value: any) {
  return JSON.stringify(value).length;
}
function buildForwardContext(params: any) {
  const { quotedMsg, replyToId, accountId, chatId, topicId } = params;
  const config = params.config ?? FALLBACK_REPLY_CONTEXT_CONFIG;
  const includeReplyToId = params.includeReplyToId !== false;
  const contextKind = params.contextKind ?? 'quoted';
  const sourceKind = params.sourceKind ?? 'merge_forward';
  const sourceDescription = sourceKind === 'merge_forward' ? 'merged-forward' : 'quoted message';
  const entries = quotedMsg.forwardedEntries ?? [];
  const includedEntries = entries.slice(0, config.maxItems);
  const structuredMaxChars = Math.max(
    4000,
    config.structuredMaxChars ?? FALLBACK_REPLY_CONTEXT_CONFIG.structuredMaxChars,
  );
  const previewMaxChars = Math.min(config.maxChars, Math.floor(structuredMaxChars * 0.45));
  const effectivePerMessageMax = Math.min(2000, previewMaxChars, config.perMessageMaxChars);
  const budgets = allocatePreviewBudgets(includedEntries, previewMaxChars, effectivePerMessageMax);
  let bodyWasTruncated = false;
  const previewEntries = includedEntries.map((entry: any, index: any) => {
    const fullContent = String(entry.content ?? '');
    const preview = previewText(fullContent, budgets[index]);
    bodyWasTruncated ||= preview.truncated;
    const resources = mapResources(entry);
    const links = extractLinks(fullContent);
    return {
      source: entry,
      body: preview.value,
      bodyChars: fullContent.length,
      bodyTruncated: preview.truncated,
      contentSha256: contentSha256(fullContent),
      resources,
      resourceCount: Array.isArray(entry.resources) ? entry.resources.length : 0,
      links,
    };
  });
  const sourceComplete = quotedMsg.forwardSourceComplete !== false;
  const omittedKnownItems = Math.max(0, entries.length - includedEntries.length);
  let inlineTruncated = bodyWasTruncated || omittedKnownItems > 0 || !sourceComplete;
  const hasResources = entries.some((entry: any) => Array.isArray(entry.resources) && entry.resources.length > 0);
  let registration: any;
  let contextRef: string | undefined;
  const rootMessageId = boundedString(replyToId);
  const makeSummary = () =>
    [
      `Feishu ${sourceDescription}: ${includedEntries.length} inline candidate(s)`,
      `known_items=${entries.length}`,
      `source_complete=${sourceComplete}`,
      contextRef ? `context_ref=${contextRef}` : undefined,
    ]
      .filter(Boolean)
      .join('; ');
  let summary = makeSummary();
  const chatMessages: any = [
    {
      message_id: rootMessageId,
      sender: boundedString(quotedMsg.senderName ?? quotedMsg.senderId ?? 'forward bundle', MAX_STRUCTURED_NAME_CHARS),
      timestamp_ms: quotedMsg.createTime,
      ...(includeReplyToId ? { is_reply_target: true } : {}),
      body: summary,
    },
    ...previewEntries.map((entry: any) => ({
      message_id: boundedString(entry.source.messageId),
      reply_to_id: boundedString(entry.source.parentMessageId),
      sender: boundedString(entry.source.senderName ?? entry.source.senderId ?? 'unknown', MAX_STRUCTURED_NAME_CHARS),
      timestamp_ms: entry.source.createTimeMs,
      body: entry.body,
      media_type:
        entry.resources.length > 0
          ? [...new Set(entry.resources.map((resource: any) => resource.type))].join(',')
          : undefined,
      media_ref: contextRef && entry.resources.length > 0 ? `${contextRef}#entry=${entry.source.index}` : undefined,
    })),
  ];
  const manifestItems = previewEntries.map((entry: any) => ({
    index: entry.source.index,
    message_id: boundedString(entry.source.messageId),
    parent_message_id: boundedString(entry.source.parentMessageId),
    depth: entry.source.depth,
    message_type: boundedString(entry.source.messageType, 128),
    sender_id: boundedString(entry.source.senderId),
    sender_name: boundedString(entry.source.senderName, MAX_STRUCTURED_NAME_CHARS),
    create_time_ms: entry.source.createTimeMs,
    body_chars: entry.bodyChars,
    body_truncated: entry.bodyTruncated,
    content_sha256: entry.contentSha256,
    resource_count: entry.resourceCount,
    resources: entry.resources,
    link_count: entry.links.length,
    links: entry.links,
  }));
  const originalManifestItems = manifestItems.length;
  const originalChatItems = Math.max(0, chatMessages.length - 1);
  const manifestSha256 = forwardManifestSha256(entries);
  let resourceMetadataOmitted = false;
  let linkMetadataOmitted = false;
  let structuredCompacted = false;
  const buildContexts = () => [
    {
      label: `Feishu ${contextKind} ${sourceDescription} context`,
      source: 'feishu',
      type: 'chat_window',
      payload: {
        relation: includeReplyToId ? 'around_reply_target' : 'around_current_message',
        order: 'oldest_to_newest',
        messages: chatMessages,
      },
    },
    {
      label: `Feishu ${contextKind} ${sourceDescription} manifest`,
      source: 'feishu',
      type: 'feishu_merge_forward_manifest',
      payload: {
        schema: sourceKind === 'merge_forward' ? 'feishu.merge_forward.v1' : 'feishu.quoted_message.v1',
        root_message_id: rootMessageId,
        known_items: entries.length,
        included_items: includedEntries.length,
        inline_messages: Math.max(0, chatMessages.length - 1),
        inline_messages_omitted: originalChatItems - Math.max(0, chatMessages.length - 1),
        manifest_items: manifestItems.length,
        manifest_items_omitted: originalManifestItems - manifestItems.length,
        omitted_known_items: omittedKnownItems,
        source_complete: sourceComplete,
        preview_bounded: inlineTruncated || structuredCompacted,
        structured_budget_chars: structuredMaxChars,
        structured_payload_compacted: structuredCompacted,
        manifest_sha256: manifestSha256,
        resource_metadata_omitted: resourceMetadataOmitted,
        link_metadata_omitted: linkMetadataOmitted,
        retrieval_available: Boolean(contextRef),
        context_ref: contextRef,
        retrieval_tool: contextRef ? 'lark_forward_context' : undefined,
        retrieval_expires_at: registration?.expiresAt,
        retrieval_store_truncated: registration?.storeTruncated,
        items: manifestItems,
      },
    },
  ];
  let structuredContexts = buildContexts();
  // Decide on-truncation retrieval from the actual full initial payload,
  // including duplicated identity metadata, labels, and manifest overhead.
  const fullStructuredOverflow = serializedChars(structuredContexts) > structuredMaxChars;
  const needsRetrieval = inlineTruncated || hasResources || fullStructuredOverflow;
  const shouldRegister =
    fullStructuredOverflow ||
    params.forceRetrieval === true ||
    config.retrieval === 'always' ||
    (config.retrieval === 'on-truncation' && needsRetrieval);
  if (shouldRegister) {
    registration = registerForwardContext({
      accountId,
      chatId,
      topicId,
      rootMessageId: replyToId,
      entries,
      sourceComplete,
    });
    contextRef = registration.contextRef;
    summary = makeSummary();
    chatMessages[0].body = summary;
    for (let index = 0; index < previewEntries.length; index += 1) {
      if (previewEntries[index].resources.length > 0)
        chatMessages[index + 1].media_ref = `${contextRef}#entry=${previewEntries[index].source.index}`;
    }
    structuredContexts = buildContexts();
  }
  if (serializedChars(structuredContexts) > structuredMaxChars) {
    structuredCompacted = true;
    for (const item of manifestItems) {
      if (item.resources?.length) {
        item.resources = [];
        resourceMetadataOmitted = true;
      }
      if (item.links?.length) {
        item.links = [];
        linkMetadataOmitted = true;
      }
    }
    structuredContexts = buildContexts();
  }
  while (serializedChars(structuredContexts) > structuredMaxChars && manifestItems.length > 0) {
    manifestItems.pop();
    structuredCompacted = true;
    structuredContexts = buildContexts();
  }
  for (const bodyLimit of [512, 256, 128, 0]) {
    if (serializedChars(structuredContexts) <= structuredMaxChars) break;
    for (let index = 1; index < chatMessages.length; index += 1) {
      const current = String(chatMessages[index].body ?? '');
      if (current.length > bodyLimit) chatMessages[index].body = previewText(current, bodyLimit).value;
    }
    inlineTruncated = true;
    structuredCompacted = true;
    structuredContexts = buildContexts();
  }
  while (serializedChars(structuredContexts) > structuredMaxChars && chatMessages.length > 1) {
    chatMessages.pop();
    inlineTruncated = true;
    structuredCompacted = true;
    structuredContexts = buildContexts();
  }
  if (serializedChars(structuredContexts) > structuredMaxChars) {
    manifestItems.length = 0;
    chatMessages.length = 1;
    resourceMetadataOmitted = true;
    linkMetadataOmitted = true;
    inlineTruncated = true;
    structuredCompacted = true;
    structuredContexts = buildContexts();
  }
  return {
    body: `[message_id=${rootMessageId}] ${summary}`,
    replyToId,
    contextRef,
    extraInboundFields: {
      ...(includeReplyToId ? { ReplyToId: replyToId } : {}),
      UntrustedStructuredContext: structuredContexts,
    },
  };
}
/** Build structured context for a merge_forward received as the current message. */
export function resolvePrimaryForwardContext(params: any) {
  const { ctx, account } = params;
  const config = params.replyContextConfig ?? FALLBACK_REPLY_CONTEXT_CONFIG;
  const hasForwardEvidence =
    Boolean(ctx.forwardedEntries?.length) ||
    (ctx.contentType === 'merge_forward' && ctx.forwardSourceComplete === false);
  if (!config.enabled || !config.structuredForward || !hasForwardEvidence) {
    return undefined;
  }
  return buildForwardContext({
    quotedMsg: {
      senderName: ctx.senderName,
      senderId: ctx.senderId,
      createTime: ctx.createTime,
      forwardedEntries: ctx.forwardedEntries,
      forwardSourceComplete: ctx.forwardSourceComplete,
    },
    replyToId: ctx.messageId,
    accountId: account.accountId,
    chatId: ctx.chatId,
    topicId: ctx.threadId ?? ctx.rootId,
    config,
    includeReplyToId: false,
    contextKind: 'current',
    forceRetrieval: params.forceRetrieval,
  });
}
/** Fetch a quoted message and preserve merged-forward structure when present. */
export async function resolveQuotedContext(params: any) {
  const { ctx, accountScopedCfg, account, log } = params;
  if (!ctx.parentId) return undefined;
  try {
    const quotedMsg = await getMessageFeishu({
      cfg: accountScopedCfg,
      messageId: ctx.parentId,
      accountId: account.accountId,
      expandForward: true,
    });
    if (!quotedMsg) return undefined;
    log(`feishu[${account.accountId}]: fetched quoted message: ${quotedMsg.content?.slice(0, 100)}`);
    const config = params.replyContextConfig ?? FALLBACK_REPLY_CONTEXT_CONFIG;
    const base: any = {
      body: legacyQuotedBody(ctx.parentId, quotedMsg),
      replyToId: ctx.parentId,
      extraInboundFields: { ReplyToId: ctx.parentId },
    };
    if (!config.enabled || !config.structuredForward) {
      return base;
    }
    const hasForwardEvidence =
      Boolean(quotedMsg.forwardedEntries?.length) ||
      (quotedMsg.contentType === 'merge_forward' && quotedMsg.forwardSourceComplete === false);
    if (hasForwardEvidence) {
      return buildForwardContext({
        quotedMsg,
        replyToId: ctx.parentId,
        accountId: account.accountId,
        chatId: ctx.chatId,
        topicId: ctx.threadId ?? ctx.rootId,
        config,
        forceRetrieval: params.forceRetrieval,
      });
    }
    const resources = Array.isArray(quotedMsg.resources) ? quotedMsg.resources : [];
    const oversizedText = String(quotedMsg.content ?? '').length > config.perMessageMaxChars;
    if (resources.length === 0 && !oversizedText) {
      return base;
    }
    // Reuse the same bounded manifest/store/tool path for a standalone
    // quoted image/file/audio/video (or an oversized rich post). This keeps
    // ordinary text quotes backward compatible while making binary evidence
    // retrievable with the scoped opaque reference.
    return buildForwardContext({
      quotedMsg: {
        ...quotedMsg,
        forwardedEntries: [
          {
            index: 1,
            messageId: quotedMsg.messageId ?? ctx.parentId,
            parentMessageId: ctx.parentId,
            depth: 0,
            messageType: quotedMsg.contentType ?? 'unknown',
            senderId: quotedMsg.senderId,
            senderName: quotedMsg.senderName,
            createTimeMs: quotedMsg.createTime,
            content: quotedMsg.content ?? '',
            resources,
          },
        ],
      },
      replyToId: ctx.parentId,
      accountId: account.accountId,
      chatId: ctx.chatId,
      topicId: ctx.threadId ?? ctx.rootId,
      config,
      sourceKind: 'message',
      forceRetrieval: params.forceRetrieval,
    });
  } catch (err: any) {
    log(`feishu[${account.accountId}]: failed to fetch quoted message: ${String(err)}`);
    return undefined;
  }
}
/** Backward-compatible text-only wrapper. */
export async function resolveQuotedContent(params: any) {
  return (await resolveQuotedContext(params))?.body;
}
