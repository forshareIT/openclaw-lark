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

export interface FeishuSessionScope {
  kind: 'group' | 'direct';
  targetId: string;
  accountId?: string;
  threadId?: string;
}

/**
 * Extract the originating Feishu chat/DM, optional accountId, and optional
 * thread scope from an OpenClaw session key, e.g.:
 *   - `agent:bill-sentinel:feishu:group:oc_xxx:thread:om_yyy`
 *   - `agent:bill-sentinel:feishu:group:oc_xxx:sender:ou_zzz`
 *   - `agent:bill-sentinel:feishu:direct:ou_zzz`
 *   - `agent:bill-sentinel:feishu:bill-sentinel:direct:ou_zzz`
 *   - `agent:bill-sentinel:feishu:bill-sentinel:group:oc_xxx:thread:om_yyy`
 */
export function parseFeishuSessionScope(sessionKey: string | null | undefined): FeishuSessionScope | undefined {
  const raw = sessionKey?.trim();
  if (!raw) return undefined;
  const parts = raw.split(':');
  const feishuIdx = parts.findIndex((p) => p.toLowerCase() === 'feishu');
  if (feishuIdx < 0 || feishuIdx + 2 >= parts.length) return undefined;

  let accountId: string | undefined;
  let kindIdx = feishuIdx + 1;
  const candidateKind = parts[kindIdx]?.toLowerCase();
  if (candidateKind !== 'group' && candidateKind !== 'direct' && candidateKind !== 'dm') {
    const nextKind = parts[kindIdx + 1]?.toLowerCase();
    if (nextKind === 'group' || nextKind === 'direct' || nextKind === 'dm') {
      accountId = parts[kindIdx]?.trim() || undefined;
      kindIdx += 1;
    } else {
      return undefined;
    }
  }

  const kindRaw = parts[kindIdx]?.toLowerCase();
  const targetId = parts[kindIdx + 1]?.trim();
  if (!targetId) return undefined;
  if (kindRaw !== 'group' && kindRaw !== 'direct' && kindRaw !== 'dm') return undefined;
  const kind: 'group' | 'direct' = kindRaw === 'group' ? 'group' : 'direct';

  let threadId: string | undefined;
  for (let i = kindIdx + 2; i + 1 < parts.length; i += 2) {
    const seg = parts[i]?.toLowerCase();
    if (seg === 'thread' || seg === 'topic') {
      const val = parts[i + 1]?.trim();
      if (val) threadId = val;
      break;
    }
  }
  return {
    kind,
    targetId,
    ...(accountId ? { accountId } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

export function stripFeishuTargetPrefix(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let cur = trimmed.includes('#') ? trimmed.slice(0, trimmed.indexOf('#')).trim() : trimmed;
  if (!cur) return null;
  if (cur.toLowerCase().startsWith('feishu:')) {
    cur = cur.slice('feishu:'.length).trim();
    if (!cur) return null;
  }
  for (const prefix of ['chat:', 'user:', 'open_id:']) {
    if (cur.toLowerCase().startsWith(prefix)) {
      cur = cur.slice(prefix.length).trim();
      return cur || null;
    }
  }
  return cur;
}
