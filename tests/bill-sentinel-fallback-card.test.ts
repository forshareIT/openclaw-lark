import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
  routeAgentEndToActiveController,
  routeAgentEventToActiveController,
  routeLlmMetricsToActiveController,
} from "../src/card/streaming-card-controller";

function makeController(overrides: Record<string, unknown> = {}) {
  const ctrl: any = new StreamingCardController({
    cfg: {
      channels: { feishu: {} },
      agents: {
        defaults: {
          models: {
            "ark-google/gemini-4-neon": { alias: "ark/google/gemini-4-neon" },
            "codex/ark/ep-20261126134156-l9pp4": { alias: "ark/codex/gpt-6.1-sol" },
          },
        },
      },
    },
    accountId: "assembly-test",
    chatId: "oc_test",
    agentId: "bill-sentinel",
    sessionKey: "agent:bill-sentinel:feishu:group:oc_test",
    replyToMessageId: "om_src",
    replyInThread: false,
    progressDisplay: "live-and-collapsed",
    nativeProgress: true,
    bufferFinalUntilComplete: true,
    toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    resolvedFooter: { status: true, elapsed: true, tokens: true, cache: true, context: false, model: true, sessionId: true },
    completionGuard: { enabled: true },
    ...overrides,
  } as any);
  ctrl.cardKit.cardMessageId = "om_card_1";
  ctrl.cardKit.cardKitCardId = "card_1";
  ctrl.ensureCardCreated = vi.fn(async () => {});
  ctrl.throttledCardUpdate = vi.fn(async () => {});
  ctrl.throttledToolUseStatusUpdate = vi.fn(async () => {});
  ctrl.updateNativeStatus = vi.fn(async () => {});
  ctrl.onReplyStart = vi.fn(async () => {});
  _registerActiveControllerForTesting(ctrl);
  return ctrl;
}

describe("Bill Sentinel fallback card continuity & live switch status", () => {
  beforeEach(() => {
    _resetActiveControllerRegistryForTesting();
  });

  it("rotates cleanly from Gemini (metrics/input) to Codex fallback (lifecycle:start, no llm_input) without freezing", async () => {
    const ctrl = makeController();
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    // 1. Primary attempt starts on ark-google/gemini-4-neon
    expect(
      routeLlmMetricsToActiveController(
        "input",
        { runId: "run-gemini-1", provider: "ark-google", model: "gemini-4-neon", sessionId: "sess-1" },
        { agentId: "bill-sentinel", sessionKey, sessionId: "sess-1" },
      ),
    ).toBe(true);
    await ctrl.agentEventChain;
    expect(ctrl.agentRunId).toBe("run-gemini-1");

    // 2. Primary hits 429 rate limit
    expect(
      await routeAgentEndToActiveController({
        runId: "run-gemini-1",
        sessionKey,
        error: "HTTP 429 Too Many Requests: rate limit exceeded",
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.terminalProgressText).toContain("⚠️ 模型 ark/google/gemini-4-neon 遇到触发限流（429），正在重试或切换备用模型…");
    expect(ctrl.updateNativeStatus).toHaveBeenCalledWith(
      "模型 ark/google/gemini-4-neon 遇到触发限流（429），正在重试或切换备用模型…",
      true,
    );

    // 3. Fallback to @openclaw/codex starts with a NEW runId and NO llm_input (only lifecycle:start)
    expect(
      routeAgentEventToActiveController({
        runId: "run-codex-2",
        sessionKey,
        stream: "lifecycle",
        data: { phase: "start" },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.agentRunId).toBe("run-codex-2");
    expect(ctrl.terminalProgressText).toContain("🔄 已切换至备用执行通道，继续排查中…");

    // 4. Codex emits live preamble & tool call — MUST NOT be dropped or frozen!
    expect(
      routeAgentEventToActiveController({
        runId: "run-codex-2",
        sessionKey,
        stream: "item",
        data: { kind: "preamble", itemId: "item_c1", progressText: "我先核查账单表分区状态。" },
      }),
    ).toBe(true);
    expect(
      routeAgentEventToActiveController({
        runId: "run-codex-2",
        sessionKey,
        stream: "tool",
        data: { phase: "start", name: "exec", toolCallId: "call_c1", args: { cmd: "echo ok" } },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.terminalProgressText).toContain("我先核查账单表分区状态。");

    // 5. Codex usage reports exact endpoint -> in-place updates switch progress line with resolved alias!
    expect(
      routeAgentEventToActiveController({
        runId: "run-codex-2",
        sessionKey,
        stream: "codex_app_server.usage",
        data: {
          phase: "last_request",
          agentId: "bill-sentinel",
          sessionId: "sess-1",
          threadId: "th-1",
          turnId: "turn-1",
          model: "ep-20261126134156-l9pp4",
          promptTokens: 1000,
          inputTokens: 200,
          cacheRead: 800,
          outputTokens: 150,
        },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.terminalProgressText).toContain("🔄 已自动切换至备用模型 ark/codex/gpt-6.1-sol，继续执行排查…");
    expect(ctrl.terminalProgressText).not.toContain("已切换至备用执行通道");

    // 6. Late events from retired run-gemini-1 MUST be ignored and never corrupt run-codex-2
    expect(
      routeAgentEventToActiveController({
        runId: "run-gemini-1",
        sessionKey,
        stream: "lifecycle",
        data: { phase: "end" },
      }),
    ).toBe(false);
    expect(ctrl.agentRunId).toBe("run-codex-2");
    expect(ctrl.nativeAttemptEnded).toBe(false);
  });

  it("rotates cleanly when Codex primary fails BEFORE emitting sessionId and falls back to Gemini (metrics/input)", async () => {
    const ctrl = makeController();
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    // Primary Codex starts (no sessionId yet) and fails via lifecycle:error (timeout)
    expect(
      routeAgentEventToActiveController({
        runId: "run-codex-primary",
        sessionKey,
        stream: "lifecycle",
        data: { phase: "start" },
      }),
    ).toBe(true);
    expect(
      routeAgentEventToActiveController({
        runId: "run-codex-primary",
        sessionKey,
        stream: "lifecycle",
        data: { phase: "error", error: "Upstream request timed out after 585s" },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.agentSessionId).toBeNull();
    expect(ctrl.terminalProgressText).toContain("⚠️ 本次模型请求遇到请求超时，正在重试或切换备用模型…");

    // Fallback to Gemini emits metrics/input with sessionId="sess-2"
    expect(
      routeLlmMetricsToActiveController(
        "input",
        { runId: "run-gemini-fallback", provider: "ark-google", model: "gemini-4-neon", sessionId: "sess-2" },
        { agentId: "bill-sentinel", sessionKey, sessionId: "sess-2" },
      ),
    ).toBe(true);
    await ctrl.agentEventChain;

    expect(ctrl.agentRunId).toBe("run-gemini-fallback");
    expect(ctrl.terminalProgressText).toContain("🔄 正在使用 ark/google/gemini-4-neon 继续执行排查…");
  });

  it("blocks unrelated lifecycle:start from hijacking a still-running healthy primary attempt", async () => {
    const ctrl = makeController();
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    expect(
      routeAgentEventToActiveController({
        runId: "run-healthy-1",
        sessionKey,
        stream: "lifecycle",
        data: { phase: "start" },
      }),
    ).toBe(true);
    await ctrl.agentEventChain;

    // A random second lifecycle:start while run-healthy-1 has NOT ended/errored must NOT hijack!
    expect(
      routeAgentEventToActiveController({
        runId: "run-stray-2",
        sessionKey,
        stream: "lifecycle",
        data: { phase: "start" },
      }),
    ).toBe(false);
    expect(ctrl.agentRunId).toBe("run-healthy-1");
  });
});
