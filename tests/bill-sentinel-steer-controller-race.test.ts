import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
  routeAgentEventToActiveController,
  routeLlmMetricsToActiveController,
} from '../src/card/streaming-card-controller';

function makeController(overrides: Record<string, unknown> = {}) {
  const ctrl: any = new StreamingCardController({
    cfg: { channels: { feishu: {} } },
    accountId: 'bill-sentinel',
    chatId: 'oc_topic_1',
    agentId: 'bill-sentinel',
    sessionKey: 'agent:bill-sentinel:feishu:group:oc_topic_1:topic:omt_1',
    replyToMessageId: 'om_queued_msg',
    replyInThread: true,
    progressDisplay: 'live-and-collapsed',
    nativeProgress: true,
    bufferFinalUntilComplete: true,
    toolUseDisplay: { mode: 'on', showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    resolvedFooter: { status: true, elapsed: true, tokens: false, cache: false, context: false, model: true, sessionId: true },
    completionGuard: { enabled: true },
    ...overrides,
  } as any);
  ctrl.ensureCardCreated = vi.fn(async () => {});
  ctrl.throttledCardUpdate = vi.fn(async () => {});
  ctrl.throttledToolUseStatusUpdate = vi.fn(async () => {});
  ctrl.updateNativeStatus = vi.fn(async () => {});
  ctrl.onReplyStart = vi.fn(async () => {});
  _registerActiveControllerForTesting(ctrl);
  return ctrl;
}

describe('StreamingCardController alias correlation vs pre-existing non-card runs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T18:58:10.000+08:00'));
    _resetActiveControllerRegistryForTesting();
  });

  afterEach(() => {
    _resetActiveControllerRegistryForTesting();
    vi.useRealTimers();
  });

  it('does not hijack an already-running non-card /steer followup run when a newly queued normal controller registers on the same sessionKey', async () => {
    const sessionKey = 'agent:bill-sentinel:feishu:group:oc_topic_1:topic:omt_1';

    // 1. At 18:58:10.675, OpenClaw starts draining a non-card /steer follow-up run
    // before any new StreamingCardController exists for this sessionKey.
    vi.setSystemTime(new Date('2026-12-03T18:58:10.675+08:00'));
    expect(
      routeAgentEventToActiveController({
        runId: 'run-steer-followup',
        sessionKey,
        stream: 'lifecycle',
        data: { phase: 'start' },
      }),
    ).toBe(false);

    // 2. At 18:58:11.452, a queued normal message releases and registers a fresh
    // unbound StreamingCardController on the exact same sessionKey.
    vi.setSystemTime(new Date('2026-12-03T18:58:11.452+08:00'));
    const ctrl = makeController({ sessionKey });

    // 3. At 18:58:11.857, the ongoing /steer follow-up emits llm_input & tool events.
    // The newly constructed controller MUST NOT alias-bind to that older run or create a card.
    vi.setSystemTime(new Date('2026-12-03T18:58:11.857+08:00'));
    expect(
      routeLlmMetricsToActiveController(
        'input',
        { runId: 'run-steer-followup', provider: 'ark-google', model: 'gemini-4-neon', sessionId: 'sess-1' },
        { agentId: 'bill-sentinel', sessionKey, sessionId: 'sess-1' },
      ),
    ).toBe(false);
    expect(
      routeAgentEventToActiveController({
        runId: 'run-steer-followup',
        sessionKey,
        stream: 'tool',
        data: { phase: 'start', name: 'exec', toolCallId: 'call_steer_1', args: { cmd: 'date' } },
      }),
    ).toBe(false);
    await ctrl.agentEventChain;

    expect(ctrl.agentRunId).toBeNull();
    expect(ctrl.ensureCardCreated).not.toHaveBeenCalled();

    // 4. Later at 18:58:12.100, a genuinely new run owned by this controller starts:
    // it MUST bind normally.
    vi.setSystemTime(new Date('2026-12-03T18:58:12.100+08:00'));
    expect(
      routeAgentEventToActiveController({
        runId: 'run-normal-owned',
        sessionKey,
        stream: 'lifecycle',
        data: { phase: 'start' },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.agentRunId).toBe('run-normal-owned');
  });
});
