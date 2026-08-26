/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Pure Card 2.0 builders and callback parsing for answer feedback.
 *
 * This module intentionally has no storage or transport dependencies. Callers
 * own turn persistence, authorization, deduplication, and card updates.
 */
const FEEDBACK_ACTION = 'openclaw_feedback';
// Feishu CardKit element_id must start with a letter, contain only
// [A-Za-z0-9_], and be no longer than 20 characters. Keep these IDs compact:
// an invalid feedback element must never make the entire terminal card update
// fail and leave an otherwise completed answer in the streaming state.
const FEEDBACK_HEADER_ELEMENT_ID = 'ocl_fb_header';
const FEEDBACK_CONTROLS_ELEMENT_ID = 'ocl_fb_controls';
const FEEDBACK_HELPFUL_PEOPLE_ELEMENT_ID = 'ocl_fb_helpful';
const FEEDBACK_RESOLVED_PEOPLE_ELEMENT_ID = 'ocl_fb_resolved';
const MAX_CARD_PARTICIPANT_IDS = 24;
const FEEDBACK_SIGNALS = new Set(['helpful', 'resolved', 'needs_improvement']);
const FEEDBACK_REASONS = new Set(['accuracy', 'incomplete', 'no_evidence', 'off_topic', 'unclear', 'other']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REASON_OPTIONS: any = [
  { code: 'accuracy', label: '事实或数据不准确' },
  { code: 'incomplete', label: '回答不完整' },
  { code: 'no_evidence', label: '缺少依据' },
  { code: 'off_topic', label: '答非所问' },
  { code: 'unclear', label: '表达不清楚' },
  { code: 'other', label: '其他' },
];
const REASON_LABELS = new Map(REASON_OPTIONS.map(({ code, label }: any) => [code, label]));
function normalizeTurnId(value: any) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return UUID_RE.test(normalized) ? normalized : null;
}
function isFeedbackSignal(value: any) {
  return typeof value === 'string' && FEEDBACK_SIGNALS.has(value);
}
function isFeedbackReason(value: any) {
  return typeof value === 'string' && FEEDBACK_REASONS.has(value);
}
function validateSelection(value: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const turnId = normalizeTurnId(value.turn_id ?? value.turnId);
  const signal = value.signal;
  const reason = value.reason;
  if (!turnId || !isFeedbackSignal(signal)) return null;
  if (signal === 'needs_improvement') {
    if (!isFeedbackReason(reason)) return null;
    return { turnId, signal, reason };
  }
  if (reason !== undefined && reason !== null && reason !== '') return null;
  return { turnId, signal };
}
function encodeOptionValue(turnId: any, reason: any) {
  return JSON.stringify({
    action: FEEDBACK_ACTION,
    turn_id: turnId,
    signal: 'needs_improvement',
    reason,
  });
}
function normalizeSelected(selected: any) {
  if (selected === undefined || selected === null) return undefined;
  const candidate = typeof selected === 'string' ? { signal: selected } : selected;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('selected feedback must be a valid signal or selection object');
  }
  const signal = candidate.signal;
  const reason = candidate.reason;
  if (!isFeedbackSignal(signal)) {
    throw new TypeError('selected feedback signal is invalid');
  }
  if (signal === 'needs_improvement') {
    if (!isFeedbackReason(reason)) {
      throw new TypeError('needs_improvement feedback requires a valid reason');
    }
    return { signal, reason };
  }
  if (reason !== undefined && reason !== null && reason !== '') {
    throw new TypeError('positive feedback cannot include an improvement reason');
  }
  return { signal };
}
function normalizeCount(value: any) {
  if (!Number.isFinite(Number(value))) return 0;
  return Math.max(0, Math.trunc(Number(value)));
}
function normalizeNames(value: any) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item: any) => typeof item === 'string' && item.trim())
    .map((item: any) =>
      item
        .trim()
        // eslint-disable-next-line no-control-regex -- reject control characters from display text
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .slice(0, 80),
    )
    .filter(Boolean)
    .slice(0, 8);
}
function normalizeParticipantIds(value: any) {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((item: any) => typeof item === 'string' && item.trim())
        .map((item: any) =>
          item
            .trim()
            // eslint-disable-next-line no-control-regex -- reject control characters from participant identifiers
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .slice(0, 256),
        )
        .filter(Boolean),
    ),
  ].slice(0, MAX_CARD_PARTICIPANT_IDS);
}
function normalizeBucket(value: any) {
  const bucket = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const count = normalizeCount(bucket.count);
  const actorNames = Array.isArray(bucket.actors)
    ? bucket.actors.map((actor: any) => actor?.displayName ?? actor?.name)
    : [];
  const names = normalizeNames(Array.isArray(bucket.names) ? bucket.names : actorNames);
  const participantIds = normalizeParticipantIds(bucket.participantIds);
  return {
    count,
    names,
    participantIds,
    hiddenCount: Math.max(normalizeCount(bucket.hiddenCount), count - Math.max(names.length, participantIds.length)),
    requesterResolved: bucket.requesterResolved === true,
  };
}
function normalizeReasonCounts(value: any) {
  if (Array.isArray(value)) {
    return value
      .map((item: any) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const reason = typeof item.reason === 'string' ? item.reason : item.code;
        if (!isFeedbackReason(reason)) return null;
        return { reason, count: normalizeCount(item.count) };
      })
      .filter((item: any) => item && item.count > 0);
  }
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value)
    .filter(([reason]: any) => isFeedbackReason(reason))
    .map(([reason, count]: any) => ({ reason, count: normalizeCount(count) }))
    .filter((item: any) => item.count > 0);
}
function normalizeSummary(value: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'signal' in value) {
    return null;
  }
  const hasSummaryShape = ['participantCount', 'helpful', 'resolved', 'needsImprovement'].some((key: any) =>
    Object.prototype.hasOwnProperty.call(value, key),
  );
  if (!hasSummaryShape) return null;
  const helpful = normalizeBucket(value.helpful);
  const resolved = normalizeBucket(value.resolved);
  const needsImprovement = normalizeBucket(value.needsImprovement);
  return {
    participantCount: normalizeCount(value.participantCount),
    helpful,
    resolved,
    needsImprovement: {
      ...needsImprovement,
      reasons: normalizeReasonCounts(value.needsImprovement?.reasons ?? value.reasons),
    },
  };
}
function feedbackButton(turnId: any, signal: any, text: any, selected: any, count: any = 0) {
  const countSuffix = count > 0 ? ` ${count}` : '';
  return {
    tag: 'button',
    name: `${FEEDBACK_ACTION}|${turnId}|${signal}`,
    text: { tag: 'plain_text', content: `${text}${countSuffix}` },
    type: selected?.signal === signal ? 'primary' : 'default',
    size: 'small',
    value: {
      action: FEEDBACK_ACTION,
      turn_id: turnId,
      signal,
    },
  };
}
function escapeMarkdownText(value: any) {
  return String(value).replace(/([\\`*_[\]{}()#+.!|>~-])/g, '\\$1');
}
function participantSummary(bucket: any) {
  if (!bucket || bucket.count <= 0) return '';
  const names = bucket.names.map(escapeMarkdownText);
  if (names.length === 0) return `${bucket.count} 人已反馈`;
  const hiddenCount = Math.max(bucket.hiddenCount, bucket.count - names.length);
  return `${names.join('、')}${hiddenCount > 0 ? ` +${hiddenCount}` : ''}`;
}
function participantElements(bucket: any, elementId: any) {
  if (!bucket || bucket.count <= 0) return [notation('\u00a0')];
  if (bucket.participantIds.length === 0) return [notation(participantSummary(bucket))];
  const hiddenCount = Math.max(bucket.hiddenCount, bucket.count - bucket.participantIds.length);
  return [
    {
      tag: 'person_list',
      element_id: elementId,
      persons: bucket.participantIds.map((id: any) => ({ id })),
      size: 'extra_small',
      show_avatar: true,
      show_name: true,
      lines: 1,
      drop_invalid_user_id: true,
    },
    ...(hiddenCount > 0 ? [notation(`另有 ${hiddenCount} 人`)] : []),
  ];
}
function improvementSummary(bucket: any) {
  if (!bucket || bucket.count <= 0) return '';
  const reasons = [...bucket.reasons]
    .sort((left: any, right: any) => right.count - left.count || left.reason.localeCompare(right.reason))
    .slice(0, 3);
  if (reasons.length === 0) return `${bucket.count} 人建议改进`;
  const visibleCount = reasons.reduce((sum: any, item: any) => sum + item.count, 0);
  const parts = reasons.map((item: any) => `${REASON_LABELS.get(item.reason) ?? item.reason} ${item.count}`);
  if (visibleCount < bucket.count) parts.push(`其他 ${bucket.count - visibleCount}`);
  return parts.join(' · ');
}
function notation(content: any) {
  return {
    tag: 'markdown',
    content: content || '\u00a0',
    text_size: 'notation',
  };
}
/**
 * Build compact Card 2.0 elements that can be appended below an answer.
 */
function buildFeedbackElements(turnId: any, selected: any) {
  const normalizedTurnId = normalizeTurnId(turnId);
  if (!normalizedTurnId) {
    throw new TypeError('turnId must be a valid UUID');
  }
  const summary = normalizeSummary(selected);
  const normalizedSelected = summary ? undefined : normalizeSelected(selected);
  const options = REASON_OPTIONS.map(({ code, label }: any) => ({
    text: { tag: 'plain_text', content: label },
    value: encodeOptionValue(normalizedTurnId, code),
  }));
  const selectedReason = normalizedSelected?.signal === 'needs_improvement' ? normalizedSelected.reason : undefined;
  const selectedReasonLabel = selectedReason
    ? REASON_OPTIONS.find((item: any) => item.code === selectedReason)?.label
    : undefined;
  const reasonSelect: any = {
    tag: 'select_static',
    name: `${FEEDBACK_ACTION}|${normalizedTurnId}|needs_improvement`,
    placeholder: {
      tag: 'plain_text',
      content: selectedReasonLabel
        ? `⚠️ 已选：${selectedReasonLabel}`
        : summary?.needsImprovement.count
          ? `⚠️ 需改进 ${summary.needsImprovement.count}`
          : '⚠️ 需改进（选择原因）',
    },
    options,
  };
  if (selectedReason) {
    reasonSelect.initial_option = encodeOptionValue(normalizedTurnId, selectedReason);
  }
  const header = summary?.participantCount
    ? {
        tag: 'column_set',
        element_id: FEEDBACK_HEADER_ELEMENT_ID,
        flex_mode: 'flow',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'center',
            elements: [notation('这条回答的效果如何？（三选一）')],
          },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [notation(`${summary.participantCount} 人参与`)],
          },
        ],
      }
    : {
        tag: 'markdown',
        element_id: FEEDBACK_HEADER_ELEMENT_ID,
        content: '这条回答的效果如何？（三选一）',
        text_size: 'notation',
      };
  const controls: any = {
    tag: 'column_set',
    element_id: FEEDBACK_CONTROLS_ELEMENT_ID,
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    margin: '4px 0 0 0',
    columns: [
      {
        tag: 'column',
        width: summary ? 'weighted' : 'auto',
        ...(summary ? { weight: 1 } : {}),
        vertical_align: 'top',
        elements: [
          feedbackButton(normalizedTurnId, 'helpful', '👍 有帮助', normalizedSelected, summary?.helpful.count),
          ...(summary ? participantElements(summary.helpful, FEEDBACK_HELPFUL_PEOPLE_ELEMENT_ID) : []),
        ],
      },
      {
        tag: 'column',
        width: summary ? 'weighted' : 'auto',
        ...(summary ? { weight: 1 } : {}),
        vertical_align: 'top',
        elements: [
          feedbackButton(normalizedTurnId, 'resolved', '✅ 已解决', normalizedSelected, summary?.resolved.count),
          ...(summary ? participantElements(summary.resolved, FEEDBACK_RESOLVED_PEOPLE_ELEMENT_ID) : []),
        ],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'top',
        elements: [reasonSelect, ...(summary ? [notation(improvementSummary(summary.needsImprovement))] : [])],
      },
    ],
  };
  return [{ tag: 'hr' }, header, controls];
}
/**
 * Build the two stable root replacements used by CardKit batchUpdate.
 *
 * The divider is intentionally excluded: it never changes after terminal
 * delivery, while the shared aggregate header and controls do.
 */
function buildFeedbackElementUpdates(turnId: any, summary: any) {
  const elements = buildFeedbackElements(turnId, summary);
  return [
    {
      elementId: FEEDBACK_HEADER_ELEMENT_ID,
      element: elements[1],
    },
    {
      elementId: FEEDBACK_CONTROLS_ELEMENT_ID,
      element: elements[2],
    },
  ];
}
function containsFeedbackAction(value: any) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsFeedbackAction);
  if (typeof value.name === 'string' && value.name.startsWith(`${FEEDBACK_ACTION}|`)) return true;
  if (value.value?.action === FEEDBACK_ACTION) return true;
  return Object.values(value).some(containsFeedbackAction);
}
function feedbackElementStart(elements: any) {
  const markerIndex = elements.findIndex((element: any) => element?.element_id === FEEDBACK_HEADER_ELEMENT_ID);
  const actionIndex = markerIndex >= 0 ? markerIndex : elements.findIndex(containsFeedbackAction);
  if (actionIndex < 0) return elements.length;
  for (let index = actionIndex - 1; index >= 0; index -= 1) {
    if (elements[index]?.tag === 'hr') return index;
  }
  return actionIndex;
}
/**
 * Replace the terminal feedback section of an existing answer card without
 * rebuilding the answer, tool trace, or runtime footer above it.
 */
function replaceFeedbackElements(card: any, turnId: any, summary: any) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw new TypeError('card must be an object');
  }
  const container = Array.isArray(card.elements)
    ? card
    : card.body && typeof card.body === 'object' && Array.isArray(card.body.elements)
      ? card.body
      : null;
  if (!container) {
    throw new TypeError('card does not contain an elements array');
  }
  const start = feedbackElementStart(container.elements);
  const nextElements: any = [...container.elements.slice(0, start), ...buildFeedbackElements(turnId, summary)];
  if (container === card) {
    return { ...card, elements: nextElements };
  }
  return {
    ...card,
    body: {
      ...card.body,
      elements: nextElements,
    },
  };
}
function decodeStringCandidate(value: any) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  const parts = trimmed.split('|');
  if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== FEEDBACK_ACTION) return null;
  return {
    action: FEEDBACK_ACTION,
    turn_id: parts[1],
    signal: parts[2],
    ...(parts[3] ? { reason: parts[3] } : {}),
  };
}
function decodeCandidate(value: any) {
  if (typeof value === 'string') return decodeStringCandidate(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.value === 'string' && value.action === undefined) {
    return decodeStringCandidate(value.value);
  }
  return value;
}
/**
 * Parse and strictly validate a `card.action.trigger` callback.
 *
 * Feishu SDK versions and component types expose the selected payload through
 * different fields, so value, option, and name are all accepted. Invalid or
 * unrelated events return null and must not be persisted by callers.
 */
function parseFeedbackCardAction(rawEvent: any) {
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return null;
  const action = rawEvent.action;
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  for (const rawCandidate of [action.value, action.option, action.name]) {
    const candidate = decodeCandidate(rawCandidate);
    if (!candidate || candidate.action !== FEEDBACK_ACTION) continue;
    const parsed = validateSelection(candidate);
    if (parsed) return parsed;
  }
  return null;
}

export { buildFeedbackElements, buildFeedbackElementUpdates, replaceFeedbackElements, parseFeedbackCardAction };
