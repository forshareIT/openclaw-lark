import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  StreamingCardController,
  _resetActiveControllerRegistryForTesting,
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
