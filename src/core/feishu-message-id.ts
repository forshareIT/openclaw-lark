const FEISHU_OPEN_MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]+$/;

export function normalizeFeishuMessageId(messageId: string | null | undefined): string | undefined {
  const trimmed = messageId?.trim();
  if (!trimmed) return undefined;
  const colonIndex = trimmed.indexOf(':');
  return colonIndex >= 0 ? trimmed.slice(0, colonIndex) : trimmed;
}

/**
 * Return `true` when the normalized identifier is a valid Feishu
 * `open_message_id` (`om_*`) accepted by `im.message.reply`.
 *
 * Rejects Feishu thread IDs (`omt_*`), OpenClaw synthetic event UUIDs
 * (e.g. `b56f9918-bf4b-480d-89f2-2aefca21ea23`), and arbitrary strings.
 */
export function isValidFeishuMessageId(messageId: string | null | undefined): boolean {
  const normalized = normalizeFeishuMessageId(messageId);
  return Boolean(normalized && FEISHU_OPEN_MESSAGE_ID_RE.test(normalized));
}

export function sanitizeFeishuMessageId(messageId: string | null | undefined): string | undefined {
  const normalized = normalizeFeishuMessageId(messageId);
  return normalized && FEISHU_OPEN_MESSAGE_ID_RE.test(normalized) ? normalized : undefined;
}
