import { beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("../src/card/cardkit.js", () => cardkitMocks);
vi.mock("../src/messaging/outbound/send.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/messaging/outbound/send.js")>();
  return {
    ...actual,
    sendCardFeishu: sendMocks.sendCardFeishu,
    updateCardFeishu: sendMocks.updateCardFeishu,
  };
});

import { CardKitApiError, isTransientTransportError } from "../src/card/card-error";
import { StreamingCardController } from "../src/card/streaming-card-controller";

function makeEprotoError(): Error & { code: string } {
  const err = new Error(
    "write EPROTO 281473294606368:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number",
  ) as Error & { code: string };
  err.code = "EPROTO";
  return err;
}

function makeController(overrides: Record<string, unknown> = {}) {
  const ctrl: any = new StreamingCardController({
    cfg: { channels: { feishu: {} } },
    accountId: "bill-sentinel",
    chatId: "oc_test_group",
    agentId: "bill-sentinel",
    sessionKey: "agent:bill-sentinel:feishu:bill-sentinel:group:oc_test_group",
    replyToMessageId: "om_src_msg",
    replyInThread: true,
    progressDisplay: "live-and-collapsed",
    nativeProgress: true,
    bufferFinalUntilComplete: true,
    transportRetryDelaysMs: [0, 0],
    toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    resolvedFooter: { status: true, elapsed: true, tokens: false, cache: false, context: false, model: false, sessionId: false },
    ...overrides,
  });
  ctrl.cardKit.cardMessageId = "om_card_1";
  ctrl.cardKit.cardKitCardId = "card_v2_1";
  ctrl.cardKit.originalCardKitCardId = "card_v2_1";
  ctrl.cardKit.cardKitSequence = 10;
  ctrl.phase = "streaming";
  return ctrl;
}

describe("isTransientTransportError", () => {
  it("matches TLS/network transport errors and 5xx responses", () => {
    expect(isTransientTransportError(makeEprotoError())).toBe(true);
    expect(isTransientTransportError({ code: "ECONNRESET", message: "read ECONNRESET" })).toBe(true);
    expect(isTransientTransportError({ cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })).toBe(true);
    expect(isTransientTransportError({ response: { status: 502 }, message: "Bad Gateway" })).toBe(true);
    expect(isTransientTransportError(new Error("socket hang up"))).toBe(true);
  });

  it("never classifies structured Feishu API business errors as transient transport errors", () => {
    expect(
      isTransientTransportError(new CardKitApiError({ api: "card.update", code: 230099, msg: "table over limit", context: "" })),
    ).toBe(false);
    expect(
      isTransientTransportError(new CardKitApiError({ api: "card.settings", code: 300309, msg: "already closed", context: "" })),
    ).toBe(false);
    expect(isTransientTransportError({ response: { status: 400, data: { code: 230011, msg: "withdrawn" } } })).toBe(false);
  });
});

describe("StreamingCardController transport resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cardkitMocks.setCardStreamingMode.mockResolvedValue(undefined);
    cardkitMocks.updateCardKitCard.mockResolvedValue(undefined);
    cardkitMocks.updateCardKitElement.mockResolvedValue(undefined);
    cardkitMocks.streamCardContent.mockResolvedValue(undefined);
    sendMocks.sendCardFeishu.mockResolvedValue({ messageId: "om_fallback_new", chatId: "oc_test_group" });
    sendMocks.updateCardFeishu.mockResolvedValue(undefined);
  });

  it("keeps CardKit streaming active across isolated transient EPROTO flush errors and resets counter on recovery", async () => {
    const ctrl = makeController();
    cardkitMocks.updateCardKitElement
      .mockRejectedValueOnce(makeEprotoError())
      .mockResolvedValue(undefined);
    ctrl.nativeStatus = "正在处理请求…";

    await ctrl.performFlush();
    expect(ctrl.cardKit.cardKitCardId).toBe("card_v2_1");
    expect(ctrl.consecutiveStreamTransportFailures).toBe(1);

    await ctrl.performFlush();
    expect(ctrl.cardKit.cardKitCardId).toBe("card_v2_1");
    expect(ctrl.consecutiveStreamTransportFailures).toBe(0);
  });

  it("suspends intermediate streaming only after 5 consecutive transient failures while keeping originalCardKitCardId", async () => {
    const ctrl = makeController();
    cardkitMocks.updateCardKitElement.mockRejectedValue(makeEprotoError());
    ctrl.nativeStatus = "正在处理请求…";

    for (let i = 0; i < 4; i += 1) {
      await ctrl.performFlush();
      expect(ctrl.cardKit.cardKitCardId).toBe("card_v2_1");
    }
    await ctrl.performFlush();
    expect(ctrl.cardKit.cardKitCardId).toBeNull();
    expect(ctrl.cardKit.originalCardKitCardId).toBe("card_v2_1");
  });

  it("retries closeStreamingMode on transient EPROTO and still updates final card even if closeStreamingMode keeps failing", async () => {
    const ctrl = makeController();
    await ctrl.onDeliver({ text: "完整最终结论，包含交付链接。" }, "final");
    ctrl.markFullyComplete();

    cardkitMocks.setCardStreamingMode.mockRejectedValue(makeEprotoError());
    cardkitMocks.updateCardKitCard.mockResolvedValueOnce(undefined);

    await ctrl.onIdle();

    // 1 initial + 2 retries = 3 attempts for closeStreamingMode
    expect(cardkitMocks.setCardStreamingMode).toHaveBeenCalledTimes(3);
    // Final card update STILL executes with monotonically increasing sequence
    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(1);
    const closeSeqs = cardkitMocks.setCardStreamingMode.mock.calls.map((c) => c[0].sequence);
    const updateSeq = cardkitMocks.updateCardKitCard.mock.calls[0]![0].sequence;
    expect(closeSeqs).toEqual([11, 12, 13]);
    expect(updateSeq).toBe(14);
    expect(JSON.stringify(cardkitMocks.updateCardKitCard.mock.calls[0]![0].card)).toContain("完整最终结论，包含交付链接。");
    expect(sendMocks.sendCardFeishu).not.toHaveBeenCalled();
  });

  it("retries updateCardKitCard on transient EPROTO with bumped sequence and succeeds", async () => {
    const ctrl = makeController();
    await ctrl.onDeliver({ text: "最终答复正文" }, "final");
    ctrl.markFullyComplete();

    cardkitMocks.updateCardKitCard
      .mockRejectedValueOnce(makeEprotoError())
      .mockRejectedValueOnce(makeEprotoError())
      .mockResolvedValueOnce(undefined);

    await ctrl.onIdle();

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(3);
    const seqs = cardkitMocks.updateCardKitCard.mock.calls.map((c) => c[0].sequence);
    expect(seqs).toEqual([12, 13, 14]);
    expect(JSON.stringify(cardkitMocks.updateCardKitCard.mock.calls[2]![0].card)).toContain("最终答复正文");
    expect(sendMocks.sendCardFeishu).not.toHaveBeenCalled();
  });

  it("falls back to sending a new reply card in thread when original card updates keep failing", async () => {
    const ctrl = makeController();
    await ctrl.onDeliver({ text: "完整最终报告与文档链接" }, "final");
    ctrl.markFullyComplete();

    cardkitMocks.updateCardKitCard.mockRejectedValue(makeEprotoError());

    await ctrl.onIdle();

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(3);
    expect(sendMocks.sendCardFeishu).toHaveBeenCalledTimes(1);
    const fallbackCall = sendMocks.sendCardFeishu.mock.calls[0]![0];
    expect(fallbackCall.to).toBe("oc_test_group");
    expect(fallbackCall.replyToMessageId).toBe("om_src_msg");
    expect(fallbackCall.replyInThread).toBe(true);
    expect(fallbackCall.card.schema).toBe("2.0");
    expect(JSON.stringify(fallbackCall.card)).toContain("完整最终报告与文档链接");
  });

  it("does not retry or send a fallback reply card when the target message was recalled/unavailable", async () => {
    const ctrl = makeController({ replyToMessageId: "om_src_recalled_unique" });
    await ctrl.onDeliver({ text: "不应发送的兜底内容" }, "final");
    ctrl.markFullyComplete();

    const recalledErr = { response: { status: 400, data: { code: 230011, msg: "message withdrawn" } } };
    cardkitMocks.setCardStreamingMode.mockRejectedValueOnce(recalledErr);

    await ctrl.onIdle();

    expect(cardkitMocks.setCardStreamingMode).toHaveBeenCalledTimes(1);
    expect(cardkitMocks.updateCardKitCard).not.toHaveBeenCalled();
    expect(sendMocks.sendCardFeishu).not.toHaveBeenCalled();
  });

  it("falls back streaming_content to cardElement.update after Feishu 10-min streaming expiry (300309) without stopping live progress", async () => {
    const ctrl = makeController({ replyToMessageId: "om_src_300309_1" });
    ctrl.lastFlushedNativeStatus = ctrl.buildNativeProgressText();
    ctrl.progress.completedText = "第一阶段进展：依赖已同步完成。";

    const closedErr = new CardKitApiError({
      api: "cardElement.content",
      code: 300309,
      msg: "ErrMsg: streaming mode is closed;",
      context: "seq=11",
    });
    cardkitMocks.streamCardContent.mockRejectedValueOnce(closedErr);

    await ctrl.performFlush();

    // CardKit stays alive; streamingModeClosed flips true; immediate fallback delivered the text via updateCardKitElement
    expect(ctrl.cardKit.cardKitCardId).toBe("card_v2_1");
    expect(ctrl.cardKit.streamingModeClosed).toBe(true);
    expect(cardkitMocks.streamCardContent).toHaveBeenCalledTimes(1);
    const streamingUpdateCalls = cardkitMocks.updateCardKitElement.mock.calls.filter(
      (c) => c[0].elementId === "streaming_content",
    );
    expect(streamingUpdateCalls).toHaveLength(1);
    expect(streamingUpdateCalls[0]![0].element.content).toContain("第一阶段进展");
    expect(streamingUpdateCalls[0]![0].sequence).toBe(12);

    // Subsequent progress update goes straight to updateCardKitElement (never calls streamCardContent again)
    ctrl.progress.completedText = "第二阶段进展：正在审批提交。";
    await ctrl.performFlush();
    expect(cardkitMocks.streamCardContent).toHaveBeenCalledTimes(1);
    const streamingUpdateCalls2 = cardkitMocks.updateCardKitElement.mock.calls.filter(
      (c) => c[0].elementId === "streaming_content",
    );
    expect(streamingUpdateCalls2).toHaveLength(2);
    expect(streamingUpdateCalls2[1]![0].element.content).toContain("第二阶段进展");

    // On terminal completion, skips redundant setCardStreamingMode(false) and updates final card cleanly
    await ctrl.onDeliver({ text: "全部步骤完成。" }, "final");
    ctrl.markFullyComplete();
    await ctrl.onIdle();
    expect(cardkitMocks.setCardStreamingMode).not.toHaveBeenCalled();
    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(cardkitMocks.updateCardKitCard.mock.calls[0]![0].card)).toContain("全部步骤完成。");
  });

  it("still preserves originalCardKitCardId if updateCardKitElement itself fails with 300309", async () => {
    const ctrl = makeController({ replyToMessageId: "om_src_300309_2" });
    ctrl.lastFlushedNativeStatus = ctrl.buildNativeProgressText();
    ctrl.progress.completedText = "进展文案";
    const closedErr = new CardKitApiError({
      api: "cardElement.content",
      code: 300309,
      msg: "ErrMsg: streaming mode is closed;",
      context: "seq=11",
    });
    cardkitMocks.streamCardContent.mockRejectedValueOnce(closedErr);
    cardkitMocks.updateCardKitElement.mockRejectedValueOnce(closedErr);

    await ctrl.performFlush();
    expect(cardkitMocks.streamCardContent).toHaveBeenCalledTimes(1);
    expect(cardkitMocks.updateCardKitElement).toHaveBeenCalledTimes(1);
    expect(ctrl.cardKit.cardKitCardId).toBeNull();
    expect(ctrl.cardKit.originalCardKitCardId).toBe("card_v2_1");
  });
});
