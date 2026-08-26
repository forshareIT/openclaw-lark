import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildCardContent } from '../src/card/builder';
import { EMPTY_REPLY_FALLBACK_TEXT } from '../src/card/reply-dispatcher-types';
import { FeishuAccountConfigSchema } from '../src/core/config-schema';
import {
  buildFeedbackElementUpdates,
  buildFeedbackElements,
  parseFeedbackCardAction,
  replaceFeedbackElements,
} from '../src/feedback/card';
import { FeedbackStore } from '../src/feedback/store';

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function collectElementIds(value: unknown, output: string[] = []): string[] {
  if (!value || typeof value !== 'object') return output;
  if (Array.isArray(value)) {
    for (const item of value) collectElementIds(item, output);
    return output;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.element_id === 'string') output.push(record.element_id);
  for (const nested of Object.values(record)) collectElementIds(nested, output);
  return output;
}

const feedbackSummary = {
  participantCount: 2,
  helpful: { count: 1, participantIds: ['ou_helpful'] },
  resolved: { count: 1, participantIds: ['ou_resolved'], requesterResolved: true },
  needsImprovement: { count: 0, reasons: [] },
};

describe('Bill Sentinel answer feedback', () => {
  it('builds refreshable CardKit elements and parses only bound feedback actions', () => {
    const turnId = '019f9b26-c1d4-7a31-8f20-a6d8e2cf5314';
    const elements = buildFeedbackElements(turnId, undefined);
    const ids = collectElementIds(elements);
    const updates = buildFeedbackElementUpdates(turnId, feedbackSummary);
    const originalCard = {
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: 'answer' }, ...elements],
      },
    };
    const refreshed = replaceFeedbackElements(originalCard, turnId, feedbackSummary);

    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((id) => /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(id))).toBe(true);
    expect(updates.map((update) => update.elementId)).toEqual(['ocl_fb_header', 'ocl_fb_controls']);
    expect(JSON.stringify(refreshed)).toContain('answer');
    expect(JSON.stringify(refreshed)).toContain('ou_helpful');
    expect(
      parseFeedbackCardAction({
        action: { value: { action: 'openclaw_feedback', turn_id: turnId, signal: 'helpful' } },
      }),
    ).toMatchObject({ turnId, signal: 'helpful' });
    expect(
      parseFeedbackCardAction({
        action: { value: { action: 'other', turn_id: turnId, signal: 'helpful' } },
      }),
    ).toBeNull();
  });

  it('binds feedback to the exact answer and persists the card sequence high-water mark', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'openclaw-lark-feedback-'));
    tempDirectories.push(directory);
    const databasePath = path.join(directory, 'feedback.sqlite');
    const turnId = '019f9b26-c1d4-7a31-8f20-a6d8e2cf5314';
    const makeStore = () =>
      new FeedbackStore({
        databasePath,
        contentMode: 'preview',
        identityDisplay: 'positive-only',
      });
    let store = makeStore();

    store.registerTurn({
      turnId,
      accountId: 'bill-sentinel',
      chatId: 'oc_group',
      promptMessageId: 'om_prompt',
      promptText: 'question',
      requesterOpenId: 'ou_requester',
    });
    store.finalizeTurn({
      turnId,
      accountId: 'bill-sentinel',
      chatId: 'oc_group',
      answerMessageId: 'om_answer',
      answerText: 'answer',
      status: 'completed',
      cardSequence: 7,
    });
    const accepted = store.recordFeedbackSelection({
      turnId,
      accountId: 'bill-sentinel',
      chatId: 'oc_group',
      messageId: 'om_answer',
      actorOpenId: 'ou_requester',
      source: 'card',
      operation: 'set',
      signal: 'helpful',
    });
    expect(accepted.accepted).toBe(true);
    expect(
      store.queryTurnFeedbackAggregate({
        turnId,
        accountId: 'bill-sentinel',
        chatId: 'oc_group',
        answerMessageId: 'om_answer',
        viewerActorOpenId: 'ou_requester',
      }),
    ).toMatchObject({
      participantCount: 1,
      helpful: { count: 1 },
      viewer: { selectedSignal: 'helpful' },
    });
    expect(() =>
      store.recordFeedbackSelection({
        turnId,
        accountId: 'bill-sentinel',
        chatId: 'oc_group',
        messageId: 'om_other',
        actorOpenId: 'ou_requester',
        source: 'card',
        operation: 'set',
        signal: 'helpful',
      }),
    ).toThrow(/message does not match/);

    const firstSequence = store.reserveCardSequence({
      turnId,
      accountId: 'bill-sentinel',
      chatId: 'oc_group',
      messageId: 'om_answer',
      minimumSequence: 7,
    });
    store.close();
    store = makeStore();
    const secondSequence = store.reserveCardSequence({
      turnId,
      accountId: 'bill-sentinel',
      chatId: 'oc_group',
      messageId: 'om_answer',
      minimumSequence: 7,
    });
    expect(secondSequence.sequence).toBeGreaterThan(firstSequence.sequence);
    store.close();
  });

  it('accepts the managed typing/feedback config and rejects an invalid emoji type', () => {
    expect(
      FeishuAccountConfigSchema.safeParse({
        typingIndicator: true,
        typingIndicatorEmoji: 'OneSecond',
        feedback: {
          enabled: true,
          contentMode: 'preview',
          databasePath: 'openclaw-lark/feedback.sqlite',
          nativeReactions: false,
          identity: { display: 'positive-only', maxVisibleNames: 2, retentionDays: 30 },
          card: { refresh: true },
          dashboard: { enabled: true },
        },
      }).success,
    ).toBe(true);
    expect(FeishuAccountConfigSchema.safeParse({ typingIndicatorEmoji: 'not-a-feishu-emoji' }).success).toBe(false);
  });

  it('renders the explicit no-reply fallback and complete session ID in the terminal footer', () => {
    const sessionId = '69183022-56aa-4c83-aac4-24bb1dd1e9ef';
    const card = buildCardContent('complete', {
      text: EMPTY_REPLY_FALLBACK_TEXT,
      isError: true,
      footer: { sessionId: true },
      footerMetrics: { sessionId },
    });
    expect(JSON.stringify(card)).toContain('No visible final response was produced.');
    expect(JSON.stringify(card)).toContain(sessionId);
  });
});
