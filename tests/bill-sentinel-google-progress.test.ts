import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
  routePreToolAssistantMessageToActiveController,
} from "../src/card/streaming-card-controller";

function makeController(overrides: Record<string, unknown> = {}) {
  const ctrl: any = new StreamingCardController({
    cfg: { channels: { feishu: {} } },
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
    resolvedFooter: { status: true, elapsed: true, tokens: false, cache: false, context: false, model: true, sessionId: true },
    completionGuard: { enabled: true },
    ...overrides,
  } as any);
  ctrl.cardKit.cardMessageId = "om_card_1";
  ctrl.cardKit.cardKitCardId = "card_1";
  ctrl.ensureCardCreated = vi.fn(async () => {});
  ctrl.throttledCardUpdate = vi.fn(async () => {});
  ctrl.throttledToolUseStatusUpdate = vi.fn(async () => {});
  ctrl.updateNativeStatus = vi.fn(async () => {});
  return ctrl;
}

describe("Google / non-commentary pre-tool progress promotion in buffered mode", () => {
  beforeEach(() => {
    _resetActiveControllerRegistryForTesting();
  });

  it("promotes pre-tool partial text into live and collapsed progress on tool start without duplicating final answer", async () => {
    const ctrl = makeController();
    const runId = "run-google-1";
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    // Turn 1: Gemini outputs pre-tool explanation text via onPartialReply (no phase=commentary)
    await ctrl.onPartialReply({ runId, text: "我将先用 exec 工具核验当前时间。" });
    expect(ctrl.terminalProgressText).toBeUndefined();

    // Tool 1 starts via onToolStart -> pre-tool text is promoted to progressText & live card updates!
    await ctrl.onToolStart({ runId, sessionKey, name: "exec", toolCallId: "call_1", phase: "start", args: { cmd: "date" } });
    expect(ctrl.terminalProgressText).toContain("我将先用 exec 工具核验当前时间。");
    expect(ctrl.throttledCardUpdate).toHaveBeenCalledTimes(1);
    expect(ctrl.buildDisplayText(false)).toContain("🧭 **实时排查进度**");

    // Turn 2: Gemini outputs second pre-tool explanation via buffered block, then tool 2 starts via onAgentEvent
    ctrl.noteBufferedBlockText("已拿到时间，继续检查账单分区状态。");
    await ctrl.onAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "start", name: "read", toolCallId: "call_2", args: { path: "status.json" } },
    });
    expect(ctrl.terminalProgressText).toContain("我将先用 exec 工具核验当前时间。");
    expect(ctrl.terminalProgressText).toContain("已拿到时间，继续检查账单分区状态。");
    expect(ctrl.throttledCardUpdate).toHaveBeenCalledTimes(2);

    // Turn 3: Final answer (NO subsequent tool call) must NOT enter progressText!
    await ctrl.onPartialReply({ runId, text: "最终结论：分区正常，时间 2026-11-28。" });
    await ctrl.onDeliver({ text: "最终结论：分区正常，时间 2026-11-28。" }, "final");
    ctrl.prepareFinalReply();

    expect(ctrl.terminalProgressText).not.toContain("最终结论");
    expect(ctrl.text.completedText).toContain("最终结论：分区正常，时间 2026-11-28。");
  });

  it("never leaks a CompletionGuard-rejected candidate into progressText", async () => {
    const ctrl = makeController();
    const runId = "run-google-guard";
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    await ctrl.onPartialReply({ runId, text: "草稿：我稍后再查。" });
    ctrl.setCompletionGuardState({ status: "revising", reason: "future-action-only" });

    // Even if a follow-up tool starts after revision, the rejected candidate must NOT be promoted.
    await ctrl.onToolStart({ runId, sessionKey, name: "exec", toolCallId: "call_rev", phase: "start" });
    expect(ctrl.terminalProgressText).toBeUndefined();
  });

  it("defers to native preamble progress (Codex / OpenAI Responses) without duplicating", async () => {
    const ctrl = makeController();
    const runId = "run-codex-1";
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    await ctrl.onProgressItem({ runId, sessionKey, kind: "preamble", itemId: "item_1", progressText: "正在查账单表结构。" });
    await ctrl.onPartialReply({ runId, text: "正在查账单表结构。" });
    await ctrl.onToolStart({ runId, sessionKey, name: "exec", toolCallId: "call_c1", phase: "start" });

    expect(ctrl.terminalProgressText).toBe("正在查账单表结构。");
  });

  it("promotes pre-tool progress even when showToolUse is off (verbose off)", async () => {
    const ctrl = makeController({
      toolUseDisplay: { mode: "off", showToolUse: false, showToolResultDetails: false, showFullPaths: false },
    });
    const runId = "run-google-quiet-tools";
    const sessionKey = "agent:bill-sentinel:feishu:group:oc_test";

    await ctrl.onPartialReply({ runId, text: "先查目录确认文件存在。" });
    await ctrl.onAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "start", name: "exec", toolCallId: "call_q1" },
    });
    expect(ctrl.terminalProgressText).toBe("先查目录确认文件存在。");
    expect(ctrl.throttledCardUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("before_message_write synchronous pre-tool progress capture (deferred delivery safe)", () => {
  beforeEach(() => {
    _resetActiveControllerRegistryForTesting();
  });

  it("captures Google Gemini thinking+text+toolCall live even when onPartialReply never fires, returning undefined synchronously", async () => {
    const sessionKey = "agent:bill-sentinel:feishu:assembly-test:direct:ou_user_1";
    const ctrl = makeController({ sessionKey, agentId: "bill-sentinel" });
    _registerActiveControllerForTesting(ctrl);

    const ret1 = routePreToolAssistantMessageToActiveController(
      {
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "**Internal** Checking model 172..." },
            { type: "text", text: "收到，正在核查模型 172（v2）的基准与对比结果差异。" },
            { type: "toolCall", name: "dispatch_action", arguments: {} },
          ],
        },
      },
      { agentId: "bill-sentinel", sessionKey },
    );
    expect(ret1).toBeUndefined();
    await ctrl.agentEventChain;

    expect(ctrl.terminalProgressText).toBe("收到，正在核查模型 172（v2）的基准与对比结果差异。");
    expect(ctrl.buildDisplayText(false)).toContain("🧭 **实时排查进度**");
    expect(ctrl.throttledCardUpdate).toHaveBeenCalledTimes(1);

    // Second milestone turn
    const ret2 = routePreToolAssistantMessageToActiveController(
      {
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Found versions" },
            { type: "text", text: "已查到两条测算任务配置，接下来核对输入指标账期。" },
            { type: "toolCall", name: "exec", arguments: {} },
          ],
        },
      },
      { agentId: "bill-sentinel", sessionKey },
    );
    expect(ret2).toBeUndefined();
    await ctrl.agentEventChain;

    expect(ctrl.terminalProgressText).toContain("收到，正在核查模型 172（v2）的基准与对比结果差异。");
    expect(ctrl.terminalProgressText).toContain("已查到两条测算任务配置，接下来核对输入指标账期。");
    expect(ctrl.throttledCardUpdate).toHaveBeenCalledTimes(2);

    // Final assistant turn WITHOUT toolCall MUST be ignored (never enters 过程更新)
    routePreToolAssistantMessageToActiveController(
      {
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "Done" },
            { type: "text", text: "结论：基准结果公式无误，差异来自过保套餐。" },
          ],
        },
      },
      { agentId: "bill-sentinel", sessionKey },
    );
    await ctrl.agentEventChain;
    expect(ctrl.terminalProgressText).not.toContain("结论：基准结果公式无误");
  });

  it("ignores Codex commentary blocks, error turns, and unrelated sessions", async () => {
    const sessionKey = "agent:bill-sentinel:feishu:assembly-test:direct:ou_user_2";
    const ctrl = makeController({ sessionKey, agentId: "bill-sentinel" });
    _registerActiveControllerForTesting(ctrl);

    // Codex native commentary message -> ignored so preamble is never duplicated
    routePreToolAssistantMessageToActiveController(
      {
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "正在核查口径。", textSignature: JSON.stringify({ v: 1, id: "msg_1", phase: "commentary" }) },
            { type: "toolCall", name: "exec", arguments: {} },
          ],
        },
      },
      { agentId: "bill-sentinel", sessionKey },
    );
    // Error turn -> ignored
    routePreToolAssistantMessageToActiveController(
      {
        message: {
          role: "assistant",
          stopReason: "error",
          content: [
            { type: "text", text: "错误文本" },
            { type: "toolCall", name: "exec", arguments: {} },
          ],
        },
      },
      { agentId: "bill-sentinel", sessionKey },
    );
    // Unrelated subagent session -> ignored
    routePreToolAssistantMessageToActiveController(
      {
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "子任务进度不应串台" },
            { type: "toolCall", name: "exec", arguments: {} },
          ],
        },
      },
      { agentId: "bill-sentinel", sessionKey: "agent:bill-sentinel:subagent:xyz" },
    );
    await ctrl.agentEventChain;
    expect(ctrl.terminalProgressText).toBeUndefined();
  });
});
