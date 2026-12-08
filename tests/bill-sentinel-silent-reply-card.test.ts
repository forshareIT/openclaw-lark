import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkCompatMocks = vi.hoisted(() => ({
  resolveDefaultAgentId: vi.fn(() => 'main'),
  getSessionEntryAsync: vi.fn(),
  resolveStorePath: vi.fn(() => '/tmp/sessions.sqlite'),
}));

const cardkitMocks = vi.hoisted(() => ({
  createCardEntity: vi.fn(),
  sendCardByCardId: vi.fn(),
  streamCardContent: vi.fn(),
  setCardStreamingMode: vi.fn(),
  updateCardKitCard: vi.fn(),
  updateCardKitElement: vi.fn(),
}));

const sendMocks = vi.hoisted(() => ({
  sendCardFeishu: vi.fn(),
  updateCardFeishu: vi.fn(),
}));

vi.mock('openclaw/plugin-sdk/agent-runtime', () => ({
  jsonResult: (v: unknown) => v,
  resolveDefaultAgentId: sdkCompatMocks.resolveDefaultAgentId,
}));

vi.mock('openclaw/plugin-sdk/session-store-runtime', () => ({
  getSessionEntry: vi.fn(),
  getSessionEntryAsync: sdkCompatMocks.getSessionEntryAsync,
  resolveStorePath: sdkCompatMocks.resolveStorePath,
}));

vi.mock('../src/card/cardkit.js', () => cardkitMocks);
vi.mock('../src/messaging/outbound/send.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/messaging/outbound/send.js')>();
  return {
    ...actual,
    sendCardFeishu: sendMocks.sendCardFeishu,
    updateCardFeishu: sendMocks.updateCardFeishu,
  };
});

import { EMPTY_REPLY_FALLBACK_TEXT, SILENT_REPLY_ACK_TEXT } from '../src/card/reply-dispatcher-types';
import { LarkClient } from '../src/core/lark-client';
import { readSessionEntryAsync } from '../src/core/sdk-compat';
import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
  routePreToolAssistantMessageToActiveController,
} from '../src/card/streaming-card-controller';

function makeController(overrides: Record<string, unknown> = {}) {
  const ctrl: any = new StreamingCardController({
    cfg: { channels: { feishu: {} } },
    accountId: 'bill-sentinel',
    chatId: 'oc_test_group',
    agentId: 'bill-sentinel',
    sessionKey: 'agent:bill-sentinel:feishu:group:oc_test_group:thread:omt_1',
    replyToMessageId: 'om_src_msg',
    replyInThread: true,
    progressDisplay: 'live-and-collapsed',
    nativeProgress: true,
    bufferFinalUntilComplete: true,
    transportRetryDelaysMs: [0, 0],
    toolUseDisplay: { mode: 'on', showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    resolvedFooter: {
      status: true,
      elapsed: true,
      tokens: true,
      cache: true,
      context: true,
      model: true,
      sessionId: true,
    },
    completionGuard: { enabled: true, agentIds: ['bill-sentinel'], maxAttempts: 1 },
    sourceText: '@李枞 应该是前端的 bug',
    ...overrides,
  });
  ctrl.cardKit.cardMessageId = 'om_card_1';
  ctrl.cardKit.cardKitCardId = 'card_v2_1';
  ctrl.cardKit.originalCardKitCardId = 'card_v2_1';
  ctrl.cardKit.cardKitSequence = 3;
  ctrl.phase = 'streaming';
  ctrl.runFooterMetrics = {
    sessionId: '89e80039-ee8d-43e1-97ef-8eea6e4d82c5',
    model: 'ark-google/gemini-4-neon',
    inputTokens: 263775,
    outputTokens: 173,
    cacheRead: 0,
    cacheWrite: 0,
  };
  return ctrl;
}

function getLastUpdatedCard(): Record<string, any> {
  expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(1);
  return cardkitMocks.updateCardKitCard.mock.calls[0][0].card;
}

describe('StreamingCardController deliberate NO_REPLY gentle card finalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetActiveControllerRegistryForTesting();
    sdkCompatMocks.resolveDefaultAgentId.mockReturnValue('main');
    sdkCompatMocks.getSessionEntryAsync.mockResolvedValue(undefined);
    cardkitMocks.setCardStreamingMode.mockResolvedValue(undefined);
    cardkitMocks.updateCardKitCard.mockResolvedValue(undefined);
    cardkitMocks.updateCardKitElement.mockResolvedValue(undefined);
    cardkitMocks.streamCardContent.mockResolvedValue(undefined);
    sendMocks.sendCardFeishu.mockResolvedValue({ messageId: 'om_fallback', chatId: 'oc_test_group' });
    sendMocks.updateCardFeishu.mockResolvedValue(undefined);
  });

  it('finalizes pre-created card gently (non-error, no empty tool panel) when onDeliver receives NO_REPLY', async () => {
    const ctrl = makeController();

    await ctrl.onDeliver({ text: 'NO_REPLY' }, 'final');
    ctrl.markFullyComplete();
    await ctrl.onIdle();

    const card = getLastUpdatedCard();
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain(SILENT_REPLY_ACK_TEXT);
    expect(cardJson).not.toContain(EMPTY_REPLY_FALLBACK_TEXT);
    expect(cardJson).not.toContain("<font color='red'>");
    expect(cardJson).not.toContain('出错');
    expect(cardJson).toContain('已完成');
    expect(cardJson).not.toContain('工具执行');
    expect(cardJson).not.toContain('暂无工具步骤');
  });

  it('finalizes gently when before_message_write observes Gemini thinking + NO_REPLY without onDeliver', async () => {
    const ctrl = makeController();
    const runId = 'ba04b42e-2687-45f4-8377-09d60f290aa7';
    ctrl.agentRunId = runId;
    _registerActiveControllerForTesting(ctrl);

    routePreToolAssistantMessageToActiveController(
      {
        runId,
        sessionKey: ctrl.deps.sessionKey,
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            { type: 'thinking', omitted: 'hidden reasoning' },
            { type: 'text', text: 'NO_REPLY' },
            { type: 'text', text: '', textSignature: 'opaque-sig' },
          ],
        },
      },
      { runId, sessionKey: ctrl.deps.sessionKey, agentId: 'bill-sentinel', channelId: 'feishu' },
    );

    ctrl.markFullyComplete();
    await ctrl.onIdle();

    const card = getLastUpdatedCard();
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain(SILENT_REPLY_ACK_TEXT);
    expect(cardJson).not.toContain(EMPTY_REPLY_FALLBACK_TEXT);
    expect(cardJson).not.toContain("<font color='red'>");
    expect(cardJson).toContain('已完成');
    expect(cardJson).not.toContain('工具执行');
  });

  it('finalizes gently when markFullyComplete receives deliberateSilent from OpenClaw dispatchResult', async () => {
    const ctrl = makeController();

    ctrl.markFullyComplete({ deliberateSilent: true });
    await ctrl.onIdle();

    const card = getLastUpdatedCard();
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain(SILENT_REPLY_ACK_TEXT);
    expect(cardJson).not.toContain(EMPTY_REPLY_FALLBACK_TEXT);
    expect(cardJson).not.toContain("<font color='red'>");
    expect(cardJson).toContain('已完成');
  });

  it('still renders red error EMPTY_REPLY_FALLBACK_TEXT when turn completes empty WITHOUT deliberate silent signal', async () => {
    const ctrl = makeController();

    ctrl.markFullyComplete();
    await ctrl.onIdle();

    const card = getLastUpdatedCard();
    const cardJson = JSON.stringify(card);
    const bodyElement = card.body.elements.find((el: any) => el.tag === 'markdown' && !el.text_size);
    expect(bodyElement?.content).toBe(EMPTY_REPLY_FALLBACK_TEXT);
    expect(cardJson).not.toContain(SILENT_REPLY_ACK_TEXT);
    expect(cardJson).toContain("<font color='red'>");
    expect(cardJson).toContain('出错');
  });

  it('never lets NO_REPLY bypass completionGuard revising/incomplete state', async () => {
    const ctrl = makeController({ sourceText: '帮我查一下今天的账单为什么少了' });
    ctrl.setCompletionGuardState({ status: 'revising', reason: 'promise-only' });

    await ctrl.onDeliver({ text: 'NO_REPLY' }, 'final');
    ctrl.markFullyComplete();
    await ctrl.onIdle();

    const card = getLastUpdatedCard();
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain('本次调查尚未完成');
    expect(cardJson).not.toContain(SILENT_REPLY_ACK_TEXT);
    expect(cardJson).toContain('调查未完成');
  });

  it('clears deliberateSilentReply if a real final answer arrives afterwards', async () => {
    const ctrl = makeController();

    await ctrl.onPartialReply({ text: 'NO_REPLY' });
    await ctrl.onDeliver({ text: '这是经过核实后的正式回答。' }, 'final');
    ctrl.markFullyComplete();
    await ctrl.onIdle();

    const card = getLastUpdatedCard();
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain('这是经过核实后的正式回答。');
    expect(cardJson).not.toContain(SILENT_REPLY_ACK_TEXT);
    expect(cardJson).not.toContain("<font color='red'>");
  });

  it('does not crash footer metrics or session entry lookup when resolveDefaultAgentId throws AgentSelectionRequiredError', async () => {
    const ownershipError = new Error(
      'AgentSelectionRequiredError: Multiple agents are configured, but this operation has no explicit owner.',
    );
    sdkCompatMocks.resolveDefaultAgentId.mockImplementation(() => {
      throw ownershipError;
    });
    sdkCompatMocks.getSessionEntryAsync.mockResolvedValue({
      sessionId: '89e80039-ee8d-43e1-97ef-8eea6e4d82c5',
      model: 'gemini-4-neon',
      inputTokens: 263775,
      outputTokens: 173,
      cacheRead: 0,
      totalTokens: 263948,
      totalTokensFresh: true,
      contextTokens: 1048576,
    });
    let prevRuntime: any;
    try {
      prevRuntime = LarkClient.runtime;
    } catch {
      prevRuntime = undefined;
    }
    LarkClient.setRuntime({} as any);
    try {
      const entry = await readSessionEntryAsync({
        cfg: { agents: { ownership: 'explicit' } } as any,
        agentId: 'bill-sentinel',
        sessionKey: 'agent:bill-sentinel:feishu:group:oc_test_group:thread:omt_1',
      });
      expect(entry?.totalTokens).toBe(263948);

      const ctrl = makeController({ cfg: { agents: { ownership: 'explicit' }, channels: { feishu: {} } } });
      const metrics = await ctrl.getRawFooterSessionMetrics();
      expect(metrics?.totalTokens).toBe(263948);
      expect(metrics?.contextTokens).toBe(1048576);
      expect(metrics?.totalTokensFresh).toBe(true);
    } finally {
      if (prevRuntime) LarkClient.setRuntime(prevRuntime);
    }
  });
});
