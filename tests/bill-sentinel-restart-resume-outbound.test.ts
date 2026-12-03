import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidFeishuMessageId } from "../src/core/targets";
import { parseFeishuSessionScope } from "../src/core/feishu-message-id";
import {
  evaluateFeishuReplyPayloadSending,
  feishuOutbound,
  isBareCoreToolFailureWarning,
  isSilentOutboundText,
  resolveFeishuSendContext,
  shouldSuppressFeishuOutboundToolPayload,
} from "../src/messaging/outbound/outbound";
import { feishuPlugin } from "../src/channel/plugin";
import { LarkClient } from "../src/core/lark-client";
import {
  _resetThreadRootCacheForTesting,
  sendTextLark,
} from "../src/messaging/outbound/deliver";
import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
} from "../src/card/streaming-card-controller";
import {
  _resetRestartCardRecoveryForTesting,
  findRestartRecoveryCard,
  saveRestartRecoveryCard,
} from "../src/card/restart-card-recovery";

const dummyCfg = { channels: { feishu: {} } } as any;

describe("Feishu open_message_id & session scope parsing", () => {
  it("accepts real om_* message IDs (including synthetic suffixes) and rejects UUIDs and omt_* thread IDs", () => {
    expect(isValidFeishuMessageId("om_x100b7ffbbbccf0e50ce822f9c668136")).toBe(true);
    expect(isValidFeishuMessageId("om_abc123:auth-complete")).toBe(true);
    expect(isValidFeishuMessageId("b56f9918-bf4b-480d-89f2-2aefca21ea23")).toBe(false);
    expect(isValidFeishuMessageId("omt_thread_123")).toBe(false);
    expect(isValidFeishuMessageId("")).toBe(false);
    expect(isValidFeishuMessageId(undefined)).toBe(false);
  });

  it("parses group thread, group, and direct scopes from OpenClaw session keys", () => {
    expect(parseFeishuSessionScope("agent:bill-sentinel:feishu:group:oc_13ff0762:thread:om_root1")).toEqual({
      kind: "group",
      targetId: "oc_13ff0762",
      threadId: "om_root1",
    });
    expect(parseFeishuSessionScope("agent:bill-sentinel:feishu:group:oc_13ff0762:sender:ou_user1")).toEqual({
      kind: "group",
      targetId: "oc_13ff0762",
    });
    expect(parseFeishuSessionScope("agent:bill-sentinel:feishu:direct:ou_user1")).toEqual({
      kind: "direct",
      targetId: "ou_user1",
    });
  });
});

describe("restart-resume / routed outbound replyToId & thread routing", () => {
  it("drops synthetic OpenClaw event UUID replyToId and falls back to valid om_* threadId with replyInThread=true", () => {
    const ctx = resolveFeishuSendContext({
      cfg: dummyCfg,
      to: "chat:oc_13ff0762c3d689cf5b1375ca811e7f85",
      accountId: "assembly-test",
      replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
      threadId: "om_x100b7ffbbbccf0e50ce822f9c668136",
    });

    expect(ctx.to).toBe("chat:oc_13ff0762c3d689cf5b1375ca811e7f85");
    expect(ctx.replyToMessageId).toBe("om_x100b7ffbbbccf0e50ce822f9c668136");
    expect(ctx.replyInThread).toBe(true);
    expect(ctx.threadId).toBe("om_x100b7ffbbbccf0e50ce822f9c668136");
  });

  it("uses om_* threadId as replyToMessageId when replyToId is absent so thread messages never leak into main group chat", () => {
    const ctx = resolveFeishuSendContext({
      cfg: dummyCfg,
      to: "chat:oc_13ff0762c3d689cf5b1375ca811e7f85",
      accountId: "assembly-test",
      replyToId: undefined,
      threadId: "om_x100b7ffbbbccf0e50ce822f9c668136",
    });

    expect(ctx.replyToMessageId).toBe("om_x100b7ffbbbccf0e50ce822f9c668136");
    expect(ctx.replyInThread).toBe(true);
  });

  it("threading.resolveReplyTransport sanitizes synthetic UUID replyToId before durable queuing", () => {
    const resolveTransport = (feishuPlugin.threading as any)?.resolveReplyTransport;
    expect(typeof resolveTransport).toBe("function");

    expect(
      resolveTransport({
        cfg: dummyCfg,
        replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
        threadId: "om_x100b7ffbbbccf0e50ce822f9c668136",
      }),
    ).toEqual({
      replyToId: "om_x100b7ffbbbccf0e50ce822f9c668136",
      threadId: "om_x100b7ffbbbccf0e50ce822f9c668136",
    });

    expect(
      resolveTransport({
        cfg: dummyCfg,
        replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
        threadId: undefined,
      }),
    ).toEqual({ replyToId: null });
  });
});

describe("hard fail-closed thread isolation & omt_* root resolution", () => {
  beforeEach(() => {
    _resetThreadRootCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("FAILS CLOSED and refuses to broadcast to main group chat when replyInThread=true has no valid om_* anchor", async () => {
    const createMock = vi.fn();
    const replyMock = vi.fn();
    const listMock = vi.fn(async () => ({ data: { items: [] } }));
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        im: {
          message: { create: createMock, reply: replyMock },
          v1: { message: { list: listMock } },
        },
      },
    } as any);

    await expect(
      sendTextLark({
        cfg: dummyCfg,
        to: "chat:oc_group_1",
        text: "Should never leak to main group",
        replyToMessageId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
        replyInThread: true,
        threadId: "omt_unresolvable_1",
      }),
    ).rejects.toThrow(/Refusing to broadcast thread-scoped Feishu message/i);

    expect(createMock).not.toHaveBeenCalled();
    expect(replyMock).not.toHaveBeenCalled();
  });

  it("resolves omt_* thread root om_* message via im.v1.message.list and replies strictly inside thread", async () => {
    const createMock = vi.fn();
    const replyMock = vi.fn(async () => ({ data: { message_id: "om_sent_in_thread", chat_id: "oc_group_1" } }));
    const listMock = vi.fn(async () => ({ data: { items: [{ message_id: "om_resolved_root_99" }] } }));
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        im: {
          message: { create: createMock, reply: replyMock },
          v1: { message: { list: listMock } },
        },
      },
    } as any);

    const res = await sendTextLark({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "Thread reply",
      replyToMessageId: undefined,
      replyInThread: true,
      threadId: "omt_thread_99",
    });

    expect(res.messageId).toBe("om_sent_in_thread");
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(replyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: "om_resolved_root_99" },
        data: expect.objectContaining({ reply_in_thread: true }),
      }),
    );
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("cross-scope / group->DM diffusion guard & tool suppression", () => {
  beforeEach(() => {
    _resetActiveControllerRegistryForTesting();
    _resetRestartCardRecoveryForTesting(null);
  });

  it("allows double-prefixed feishu:chat:oc_* conversationId matching the same group session", () => {
    const decision = evaluateFeishuReplyPayloadSending(
      {
        kind: "final",
        channel: "feishu",
        sessionKey: "agent:bill-sentinel:feishu:group:oc_group_1:topic:omt_topic_1",
      },
      {
        channelId: "feishu",
        accountId: "default",
        conversationId: "feishu:chat:oc_group_1",
      },
    );
    expect(decision).toBeUndefined();
  });

  it("blocks group/thread session replies from diffusing to a DM ou_* or a different group oc_*", () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_A:thread:om_root_1";
    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "result" } },
        { channelId: "feishu", conversationId: "user:ou_someone_dm", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_cross_scope_diffusion_blocked" });

    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "result" } },
        { channelId: "feishu", conversationId: "chat:oc_group_B", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_cross_scope_diffusion_blocked" });

    // Same group is allowed
    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "result" } },
        { channelId: "feishu", conversationId: "chat:oc_group_A", sessionKey: sk },
      ),
    ).toBeUndefined();
  });

  it("suppresses raw Exec / Read tool payloads during restart-resume but allows active StreamingCardController", () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_13ff0762:thread:om_root";
    expect(
      shouldSuppressFeishuOutboundToolPayload(
        { kind: "tool", channel: "feishu", sessionKey: sk, payload: { text: "Read: /opt/tiger/secret" } },
        { channelId: "feishu", sessionKey: sk },
      ),
    ).toBe(true);

    const ctrl = new StreamingCardController({
      cfg: dummyCfg,
      accountId: "assembly-test",
      chatId: "oc_13ff0762",
      agentId: "bill-sentinel",
      sessionKey: sk,
      replyToMessageId: "om_root",
      replyInThread: true,
      progressDisplay: "live-and-collapsed",
      nativeProgress: true,
      bufferFinalUntilComplete: true,
      toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
      resolvedFooter: { status: true, elapsed: true, tokens: true, cache: true, context: true, model: true, sessionId: true },
      completionGuard: { enabled: true },
    } as any);
    _registerActiveControllerForTesting(ctrl, sk, "run-active-card");

    expect(
      shouldSuppressFeishuOutboundToolPayload(
        { kind: "tool", channel: "feishu", sessionKey: sk, runId: "run-active-card", payload: { text: "Exec" } },
        { channelId: "feishu", sessionKey: sk, runId: "run-active-card" },
      ),
    ).toBe(false);
  });
});

describe("in-place restart-interrupted card recovery", () => {
  let tmpDir: string;
  let storeFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-restart-rec-"));
    storeFile = path.join(tmpDir, "restart-recovery-cards.json");
    _resetRestartCardRecoveryForTesting(storeFile);
    _resetActiveControllerRegistryForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetRestartCardRecoveryForTesting(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("updates the original aborted CardKit card in place on restart-resume without creating a new chat message", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:thread:om_root_1";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "assembly-test",
      chatId: "oc_group_1",
      threadId: "om_root_1",
      replyToMessageId: "om_root_1",
      replyInThread: true,
      cardId: "7713821104901607042",
      cardMessageId: "om_card_orig_1",
      sequence: 84,
      resolvedFooter: { status: true, elapsed: true, sessionId: true },
      sessionId: "e117dbf9-09b3-40c6-bfbe-a0b901b4f9b9",
      createdAt: Date.now() - 60_000,
      abortedAt: Date.now() - 10_000,
    });

    const cardUpdateMock = vi.fn(async () => ({ code: 0, msg: "success" }));
    const msgCreateMock = vi.fn();
    const msgReplyMock = vi.fn();
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { update: cardUpdateMock } } },
        im: { message: { create: msgCreateMock, reply: msgReplyMock } },
      },
    } as any);

    // Simulate reply_payload_sending recording route hint before outbound sendText
    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "**结论**：恢复完成" } },
      { channelId: "feishu", accountId: "assembly-test", conversationId: "chat:oc_group_1", sessionKey: sk },
    );

    const res = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "**结论**：恢复完成",
      accountId: "assembly-test",
      replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
      threadId: "om_root_1",
    });

    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    expect(cardUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { card_id: "7713821104901607042" },
        data: expect.objectContaining({ sequence: 85 }),
      }),
    );
    expect(msgCreateMock).not.toHaveBeenCalled();
    expect(msgReplyMock).not.toHaveBeenCalled();
    expect(res.messageId).toBe("om_card_orig_1");
    // Record consumed after in-place recovery
    expect(findRestartRecoveryCard({ sessionKey: sk, accountId: "assembly-test", chatId: "oc_group_1", threadId: "om_root_1" })).toBeUndefined();
  });

  it("falls back strictly to in-thread reply (never main group chat) if CardKit card update fails", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:thread:om_root_1";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "assembly-test",
      chatId: "oc_group_1",
      threadId: "om_root_1",
      replyToMessageId: "om_root_1",
      replyInThread: true,
      cardId: "7713821104901607042",
      cardMessageId: "om_card_orig_1",
      sequence: 84,
      createdAt: Date.now() - 60_000,
      abortedAt: Date.now() - 10_000,
    });

    const cardUpdateMock = vi.fn(async () => {
      throw new Error("card expired");
    });
    const msgCreateMock = vi.fn();
    const msgReplyMock = vi.fn(async () => ({ data: { message_id: "om_fallback_in_thread", chat_id: "oc_group_1" } }));
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { update: cardUpdateMock } } },
        im: { message: { create: msgCreateMock, reply: msgReplyMock } },
      },
    } as any);

    const res = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "恢复完成结论",
      accountId: "assembly-test",
      replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
      threadId: "om_root_1",
    });

    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    expect(msgCreateMock).not.toHaveBeenCalled();
    expect(msgReplyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: "om_root_1" },
        data: expect.objectContaining({ reply_in_thread: true }),
      }),
    );
    expect(res.messageId).toBe("om_fallback_in_thread");
  });

  it("clears stale recovery record when a fresh user turn starts a new StreamingCardController in the same thread", () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:thread:om_root_1";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "assembly-test",
      chatId: "oc_group_1",
      threadId: "om_root_1",
      replyInThread: true,
      cardId: "7713821104901607042",
      sequence: 84,
      createdAt: Date.now() - 60_000,
      abortedAt: Date.now() - 10_000,
    });
    expect(findRestartRecoveryCard({ sessionKey: sk })).toBeDefined();

    new StreamingCardController({
      cfg: dummyCfg,
      accountId: "assembly-test",
      chatId: "oc_group_1",
      agentId: "bill-sentinel",
      sessionKey: sk,
      replyToMessageId: "om_root_1",
      replyInThread: true,
      progressDisplay: "live-and-collapsed",
      nativeProgress: true,
      bufferFinalUntilComplete: true,
      toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
      resolvedFooter: { status: true, elapsed: true, tokens: true, cache: true, context: true, model: true, sessionId: true },
      completionGuard: { enabled: true },
    } as any);

    expect(findRestartRecoveryCard({ sessionKey: sk })).toBeUndefined();
  });

  it("repro d6950c23: updates original DM CardKit card in place when inbound saved oc_ chatId and post-restart outbound sends to user:ou_ openId", async () => {
    const sk = "agent:bill-sentinel:feishu:bill-sentinel:direct:ou_f4a5c2472d0232308841d4899fe03169";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "bill-sentinel",
      chatId: "oc_9bb0bbad4b67d1f08ce9513bcafb2d8f",
      replyToMessageId: "om_x100b7e3468e1dca8e84b142f0aaf46a",
      replyInThread: false,
      cardId: "7714668781918654215",
      cardMessageId: "om_x100b7e346896fcacb4cbb21b20722fa",
      sequence: 6,
      resolvedFooter: { status: true, elapsed: true, sessionId: true },
      sessionId: "d6950c23-a2da-4979-b68f-5b7d9b4ab94f",
      createdAt: Date.now() - 40_000,
      abortedAt: Date.now() - 10_000,
    });

    const cardCreateMock = vi.fn();
    const cardUpdateMock = vi.fn(async () => ({ code: 0, msg: "success" }));
    const msgCreateMock = vi.fn();
    const msgReplyMock = vi.fn();
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { create: cardCreateMock, update: cardUpdateMock } } },
        im: { message: { create: msgCreateMock, reply: msgReplyMock } },
      },
    } as any);

    // Post-restart DM outbound sends to `user:ou_...` instead of `chat:oc_...`
    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "**核心判断**：重启恢复完成。" } },
      { channelId: "feishu", accountId: "bill-sentinel", conversationId: "user:ou_f4a5c2472d0232308841d4899fe03169", sessionKey: sk },
    );

    const res = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "user:ou_f4a5c2472d0232308841d4899fe03169",
      text: "**核心判断**：重启恢复完成。",
      accountId: "bill-sentinel",
    });

    // Must update original card 7714668781918654215 in place (seq=7), NOT create a new background tracker card!
    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    expect(cardUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { card_id: "7714668781918654215" },
        data: expect.objectContaining({ sequence: 7 }),
      }),
    );
    expect(cardCreateMock).not.toHaveBeenCalled();
    expect(msgCreateMock).not.toHaveBeenCalled();
    expect(msgReplyMock).not.toHaveBeenCalled();
    expect(res.messageId).toBe("om_x100b7e346896fcacb4cbb21b20722fa");
    expect(findRestartRecoveryCard({ sessionKey: sk, accountId: "bill-sentinel", chatId: "ou_f4a5c2472d0232308841d4899fe03169" })).toBeUndefined();
  });

  it("matches DM recovery card by direct:ou_ fallback without sessionKey while strictly isolating group recovery cards", () => {
    const dmSk = "agent:bill-sentinel:feishu:bill-sentinel:direct:ou_dm_user_1";
    saveRestartRecoveryCard({
      sessionKey: dmSk,
      accountId: "bill-sentinel",
      chatId: "oc_dm_p2p_chat_1",
      replyInThread: false,
      cardId: "card_dm_1",
      sequence: 3,
      createdAt: Date.now() - 20_000,
      abortedAt: Date.now() - 5_000,
    });
    const groupSk = "agent:bill-sentinel:feishu:group:oc_group_iso_1";
    saveRestartRecoveryCard({
      sessionKey: groupSk,
      accountId: "bill-sentinel",
      chatId: "oc_group_iso_1",
      replyInThread: false,
      cardId: "card_group_1",
      sequence: 5,
      createdAt: Date.now() - 20_000,
      abortedAt: Date.now() - 5_000,
    });

    // DM lookup by ou_ without sessionKey succeeds via direct scope targetId
    expect(findRestartRecoveryCard({ accountId: "bill-sentinel", chatId: "ou_dm_user_1" })?.cardId).toBe("card_dm_1");
    // Unrelated DM user does not match
    expect(findRestartRecoveryCard({ accountId: "bill-sentinel", chatId: "ou_other_user" })).toBeUndefined();
    // Group card is NEVER matched by a DM open_id or another group chatId
    expect(findRestartRecoveryCard({ sessionKey: groupSk, accountId: "bill-sentinel", chatId: "ou_dm_user_1" })).toBeUndefined();
    expect(findRestartRecoveryCard({ sessionKey: groupSk, accountId: "bill-sentinel", chatId: "oc_group_other" })).toBeUndefined();
    expect(findRestartRecoveryCard({ sessionKey: groupSk, accountId: "bill-sentinel", chatId: "oc_group_iso_1" })?.cardId).toBe("card_group_1");
  });
});

describe("outbound NO_REPLY and bare core tool-failure warning suppression (custom.14)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("classifies exact NO_REPLY and bare core tool-failure warnings without false positives", () => {
    expect(isSilentOutboundText("NO_REPLY")).toBe(true);
    expect(isSilentOutboundText("  NO_REPLY\n")).toBe(true);
    expect(isSilentOutboundText("no_reply")).toBe(true);
    expect(isSilentOutboundText("NO_REPLY with explanation")).toBe(false);

    expect(isBareCoreToolFailureWarning("⚠️ Process failed")).toBe(true);
    expect(isBareCoreToolFailureWarning("⚠️ Process failed (exit 1).")).toBe(true);
    expect(isBareCoreToolFailureWarning("⚠️ Exec failed")).toBe(true);
    expect(isBareCoreToolFailureWarning("⚠️ Exec timed out after 10s.")).toBe(true);
    expect(isBareCoreToolFailureWarning("⚠️ Read blocked: invalid arguments")).toBe(true);

    // Must NOT suppress real agent/model failures or multi-line user explanations
    expect(isBareCoreToolFailureWarning("⚠️ Agent failed before reply: upstream timeout")).toBe(false);
    expect(isBareCoreToolFailureWarning("⚠️ Model login failed on the gateway. Please try again.")).toBe(false);
    expect(isBareCoreToolFailureWarning("⚠️ Process failed\n已定位原因：上游任务超时")).toBe(false);
    expect(isBareCoreToolFailureWarning("当前进展：同步仍未完成")).toBe(false);
  });

  it("cancels NO_REPLY and bare non-card tool-failure warnings in reply_payload_sending hook", () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:thread:omt_thread_1";
    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "NO_REPLY" } },
        { channelId: "feishu", accountId: "bill-sentinel", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_silent_reply_token_suppressed" });

    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: "⚠️ Process failed" } },
        { channelId: "feishu", accountId: "bill-sentinel", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_non_card_tool_failure_warning_suppressed" });

    // Real agent failure notice passes through
    expect(
      evaluateFeishuReplyPayloadSending(
        {
          kind: "final",
          channel: "feishu",
          sessionKey: sk,
          payload: { text: "⚠️ Agent failed before reply: gateway disconnected" },
        },
        { channelId: "feishu", accountId: "bill-sentinel", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toBeUndefined();
  });

  it("drops NO_REPLY and bare tool-failure warnings silently in sendText, sendMedia, and sendPayload", async () => {
    const createMock = vi.fn();
    const replyMock = vi.fn();
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: { im: { message: { create: createMock, reply: replyMock } } },
    } as any);

    const r1 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "NO_REPLY",
      accountId: "bill-sentinel",
      threadId: "omt_1",
    });
    const r2 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "⚠️ Process failed",
      accountId: "bill-sentinel",
      threadId: "omt_1",
    });
    const r3 = await feishuOutbound.sendPayload!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      payload: { text: "  NO_REPLY  " },
      accountId: "bill-sentinel",
      threadId: "omt_1",
    });
    const r4 = await feishuOutbound.sendMedia!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "⚠️ Exec failed",
      mediaUrl: undefined as any,
      accountId: "bill-sentinel",
      threadId: "omt_1",
    });

    expect(r1).toEqual({ channel: "feishu", messageId: "", chatId: "chat:oc_group_1" });
    expect(r2).toEqual({ channel: "feishu", messageId: "", chatId: "chat:oc_group_1" });
    expect(r3).toEqual({ channel: "feishu", messageId: "", chatId: "chat:oc_group_1" });
    expect(r4).toEqual({ channel: "feishu", messageId: "", chatId: "chat:oc_group_1" });
    expect(createMock).not.toHaveBeenCalled();
    expect(replyMock).not.toHaveBeenCalled();
  });
});
