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
  RESTART_INTERRUPTED_NOTICE,
  RESTART_RESUMING_NOTICE,
  _resetRestartCardRecoveryForTesting,
  finalizeRestartRecoveryFailure,
  findRestartRecoveryCard,
  markGatewayStopping,
  observeRestartRecoveryRunStarted,
  observeRestartRecoveryToolEvent,
  saveRestartRecoveryCard,
} from "../src/card/restart-card-recovery";
import {
  _resetBackgroundTaskCardForTesting,
  observeBackgroundRunLlmMetrics,
} from "../src/card/background-task-card";
import { closeFeedbackStores, FeedbackStore } from "../src/feedback/store";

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

  it("Gap 1: preserves non-empty partial answer AND appends restart interruption notice + footer status + feedback metadata on abortCard", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:thread:omt_topic_1";
    const turnId = "11111111-1111-4111-8111-111111111111";
    const cardUpdateMock = vi.fn(async () => ({ code: 0, msg: "success" }));
    const cardSettingsMock = vi.fn(async () => ({ code: 0, msg: "success" }));
    vi.spyOn(LarkClient, "runtime", "get").mockReturnValue({
      state: { resolveStateDir: () => tmpDir },
    } as any);
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: {
          v1: {
            card: {
              update: cardUpdateMock,
              settings: cardSettingsMock,
            },
          },
        },
      },
    } as any);

    const ctrl = new StreamingCardController({
      cfg: dummyCfg,
      accountId: "bill-sentinel",
      chatId: "oc_group_1",
      threadId: "omt_topic_1",
      agentId: "bill-sentinel",
      sessionKey: sk,
      replyToMessageId: "om_question_1",
      replyInThread: true,
      progressDisplay: "live-and-collapsed",
      nativeProgress: true,
      bufferFinalUntilComplete: true,
      toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
      resolvedFooter: {
        status: true,
        elapsed: true,
        tokens: true,
        cache: true,
        context: true,
        model: true,
        sessionId: true,
      },
      completionGuard: { enabled: true },
      feedback: {
        turnId,
        accountId: "bill-sentinel",
        agentId: "bill-sentinel",
        sessionKey: sk,
        chatId: "oc_group_1",
        threadId: "omt_topic_1",
        sourceMessageId: "om_question_1",
        requesterId: "ou_requester_1",
        chatType: "group",
        sourceText: "帮我查询今年7月1日到现在做过价格变更的商品清单",
        eligibleSkills: ["billing-product"],
        startedAt: Date.now() - 120_000,
      },
    } as any);
    (ctrl as any).cardKit.cardKitCardId = "card_restart_gap1";
    (ctrl as any).cardKit.originalCardKitCardId = "card_restart_gap1";
    (ctrl as any).cardKit.cardMessageId = "om_card_gap1";
    (ctrl as any).cardKit.cardKitSequence = 4;
    (ctrl as any).phase = "streaming";
    (ctrl as any).agentSessionId = "04372713-7d32-4d8a-a3aa-9bd3fce165ac";
    (ctrl as any).text.accumulatedText = "已完成初步拉取，正在汇总商品计费项变更明细...";
    (ctrl as any).progress.completedText = "已核验 282 个商品版本历史";

    await ctrl.abortCard({ isRestartShutdown: true });

    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    const updatedCardJson = JSON.parse((cardUpdateMock.mock.calls[0][0] as any).data.card.data);
    const serialized = JSON.stringify(updatedCardJson);
    // Must keep partial progress AND explicitly display restart interruption notice
    expect(serialized).toContain("已完成初步拉取，正在汇总商品计费项变更明细...");
    expect(serialized).toContain(RESTART_INTERRUPTED_NOTICE);
    expect(serialized).toContain("服务重启中（待自动恢复）");
    expect(serialized).not.toContain('"已停止"');

    // Must persist preAbortText, preAbortProgressText, and feedback metadata for post-restart parity
    const saved = findRestartRecoveryCard({ sessionKey: sk, accountId: "bill-sentinel", chatId: "oc_group_1", threadId: "omt_topic_1" });
    expect(saved).toBeDefined();
    expect(saved?.preAbortText).toContain("已完成初步拉取");
    expect(saved?.preAbortProgressText).toContain("已核验 282 个商品版本历史");
    expect(saved?.feedback?.turnId).toBe(turnId);
    expect(saved?.feedback?.sourceMessageId).toBe("om_question_1");
    expect(saved?.feedback?.requesterId).toBe("ou_requester_1");
    expect(saved?.sessionId).toBe("04372713-7d32-4d8a-a3aa-9bd3fce165ac");
  });

  it("Gaps 2 & 3: refreshes card live during recovery (resuming + tool steps) and delivers complete terminal card with full footer metrics, progress panel, and feedback controls", async () => {
    _resetRestartCardRecoveryForTesting(storeFile, { progressThrottleMs: 0 });
    _resetBackgroundTaskCardForTesting();
    const dbPath = path.join(tmpDir, "feedback.sqlite");
    const origTurnId = "22222222-2222-4222-8222-222222222222";
    const prodCfg = {
      channels: {
        feishu: {
          appId: "cli_bill_sentinel",
          appSecret: "secret",
          footer: {
            status: true,
            elapsed: true,
            tokens: true,
            cache: true,
            context: true,
            model: true,
            sessionId: true,
          },
          feedback: {
            enabled: true,
            contentMode: "preview",
            databasePath: dbPath,
            nativeReactions: true,
          },
          accounts: {
            "bill-sentinel": {
              enabled: true,
              appId: "cli_bill_sentinel",
              appSecret: "secret",
            },
          },
        },
      },
    } as any;

    const sk = "agent:bill-sentinel:feishu:group:oc_group_live:thread:omt_topic_live";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "bill-sentinel",
      chatId: "oc_group_live",
      threadId: "omt_topic_live",
      replyToMessageId: "om_question_live",
      replyInThread: true,
      cardId: "card_live_rec_1",
      cardMessageId: "om_card_live_rec_1",
      sequence: 10,
      resolvedFooter: {
        status: true,
        elapsed: true,
        tokens: true,
        cache: true,
        context: true,
        model: true,
        sessionId: true,
      },
      sessionId: "04372713-7d32-4d8a-a3aa-9bd3fce165ac",
      createdAt: Date.now() - 180_000,
      abortedAt: Date.now() - 30_000,
      preAbortText: "重启前已完成基础数据拉取",
      preAbortProgressText: "重启前步骤：查询 RDS 商品版本表",
      feedback: {
        turnId: origTurnId,
        accountId: "bill-sentinel",
        agentId: "bill-sentinel",
        sessionKey: sk,
        chatId: "oc_group_live",
        threadId: "omt_topic_live",
        sourceMessageId: "om_question_live",
        requesterId: "ou_requester_live",
        chatType: "group",
        sourceText: "查询价格变更清单",
        eligibleSkills: ["billing-product"],
        startedAt: Date.now() - 180_000,
      },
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

    try {
      // 1. Recovery run starts -> updates interrupted card in place to resuming status (seq 11)
      const started = await observeRestartRecoveryRunStarted({
        sessionKey: sk,
        runId: "run-resumed-1",
        sessionId: "04372713-7d32-4d8a-a3aa-9bd3fce165ac",
        cfg: prodCfg,
      });
      expect(started).toBe(true);
      expect(cardUpdateMock).toHaveBeenCalledTimes(1);
      expect((cardUpdateMock.mock.calls[0][0] as any).data.sequence).toBe(11);
      const resumingCardStr = (cardUpdateMock.mock.calls[0][0] as any).data.card.data;
      expect(resumingCardStr).toContain(RESTART_RESUMING_NOTICE);
      expect(resumingCardStr).toContain("重启前已完成基础数据拉取");
      expect(resumingCardStr).toContain("重启恢复排查中");

      // 2. Tool calls during recovery refresh progress in place with monotonic sequence (seq 12, 13)
      await observeRestartRecoveryToolEvent({
        phase: "start",
        sessionKey: sk,
        toolName: "exec",
        cfg: prodCfg,
      });
      await observeRestartRecoveryToolEvent({
        phase: "result",
        sessionKey: sk,
        toolName: "exec",
        durationMs: 1400,
        cfg: prodCfg,
      });
      expect(cardUpdateMock).toHaveBeenCalledTimes(3);
      expect((cardUpdateMock.mock.calls[1][0] as any).data.sequence).toBe(12);
      expect((cardUpdateMock.mock.calls[1][0] as any).data.card.data).toContain("当前：执行命令");
      expect((cardUpdateMock.mock.calls[2][0] as any).data.sequence).toBe(13);
      expect((cardUpdateMock.mock.calls[2][0] as any).data.card.data).toContain("已完成 1 步工具调用");

      // 3. LLM usage observed during resumed run feeds full footer metrics
      observeBackgroundRunLlmMetrics(
        "input",
        { runId: "run-resumed-1", sessionId: "04372713-7d32-4d8a-a3aa-9bd3fce165ac", provider: "ark", model: "google/gemini-4-neon" },
        { sessionKey: sk, agentId: "bill-sentinel" },
      );
      observeBackgroundRunLlmMetrics(
        "output",
        {
          runId: "run-resumed-1",
          sessionId: "04372713-7d32-4d8a-a3aa-9bd3fce165ac",
          provider: "ark",
          model: "google/gemini-4-neon",
          usage: { input: 12_000, output: 3_400, cacheRead: 80_000, cacheWrite: 0 },
        },
        { sessionKey: sk, agentId: "bill-sentinel" },
      );

      // 4. Final reply delivered via outbound -> updates card in place at seq 14 with full parity
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, runId: "run-resumed-1", payload: { text: "**结论**：共 282 个商品发生价格变更。" } },
        { channelId: "feishu", accountId: "bill-sentinel", conversationId: "chat:oc_group_live", sessionKey: sk, runId: "run-resumed-1" },
      );

      const res = await feishuOutbound.sendText!({
        cfg: prodCfg,
        to: "chat:oc_group_live",
        text: "**结论**：共 282 个商品发生价格变更。",
        accountId: "bill-sentinel",
        threadId: "omt_topic_live",
      });

      expect(res.messageId).toBe("om_card_live_rec_1");
      expect(cardUpdateMock).toHaveBeenCalledTimes(4);
      expect((cardUpdateMock.mock.calls[3][0] as any).data.sequence).toBe(14);
      const finalCardStr = (cardUpdateMock.mock.calls[3][0] as any).data.card.data;
      expect(finalCardStr).toContain("共 282 个商品发生价格变更");
      expect(finalCardStr).toContain("已完成");
      expect(finalCardStr).toContain("ark/google/gemini-4-neon");
      expect(finalCardStr).toContain("↑ 12.0k ↓ 3.4k");
      expect(finalCardStr).toContain("缓存读取 80.0k (87%)");
      expect(finalCardStr).toContain("会话 ID：04372713-7d32-4d8a-a3aa-9bd3fce165ac");
      // Collapsible progress summary includes pre-abort + recovery steps
      expect(finalCardStr).toContain("重启前步骤：查询 RDS 商品版本表");
      expect(finalCardStr).toContain("服务重启后已自动恢复，续跑执行 1 步工具调用");
      // Feedback buttons present and reuse original turnId
      expect(finalCardStr).toContain("👍 有帮助");
      expect(finalCardStr).toContain("✅ 已解决");
      expect(finalCardStr).toContain(origTurnId);

      // Feedback SQLite store persisted the completed turn with matching sequence 14
      const store = new FeedbackStore({ databasePath: dbPath, cleanupEnabled: false });
      try {
        const turn = store.getTurn(origTurnId);
        expect(turn?.status).toBe("completed");
        expect(turn?.primary_answer_message_id).toBe("om_card_live_rec_1");
        const seqRow = (store as any).db
          .prepare("SELECT last_sequence FROM feedback_card_sequences WHERE turn_id = ?")
          .get(origTurnId);
        expect(seqRow?.last_sequence).toBe(14);
      } finally {
        store.close();
      }

      expect(msgCreateMock).not.toHaveBeenCalled();
      expect(msgReplyMock).not.toHaveBeenCalled();
      expect(findRestartRecoveryCard({ sessionKey: sk })).toBeUndefined();
    } finally {
      closeFeedbackStores();
      _resetBackgroundTaskCardForTesting();
    }
  });

  it("Gap 3: retries without charts (sequence + 1) if CardKit rejects VChart elements during recovery delivery and syncs feedback cardSequence", async () => {
    const dbPath = path.join(tmpDir, "feedback-chart-fallback.sqlite");
    const chartTurnId = "33333333-3333-4333-8333-333333333333";
    const prodCfg = {
      channels: {
        feishu: {
          appId: "cli_bill_sentinel",
          appSecret: "secret",
          footer: { status: true, elapsed: true, sessionId: true },
          feedback: { enabled: true, databasePath: dbPath },
          accounts: {
            "bill-sentinel": { enabled: true, appId: "cli_bill_sentinel", appSecret: "secret" },
          },
        },
      },
    } as any;

    const sk = "agent:bill-sentinel:feishu:group:oc_chart_fb:thread:omt_chart_1";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "bill-sentinel",
      chatId: "oc_chart_fb",
      threadId: "omt_chart_1",
      replyToMessageId: "om_q_chart",
      replyInThread: true,
      cardId: "card_chart_fb_1",
      cardMessageId: "om_card_chart_fb_1",
      sequence: 20,
      resolvedFooter: { status: true, elapsed: true, sessionId: true },
      sessionId: "sess-chart-fb",
      createdAt: Date.now() - 60_000,
      abortedAt: Date.now() - 10_000,
      feedback: {
        turnId: chartTurnId,
        accountId: "bill-sentinel",
        agentId: "bill-sentinel",
        sessionKey: sk,
        chatId: "oc_chart_fb",
        threadId: "omt_chart_1",
        sourceMessageId: "om_q_chart",
        startedAt: Date.now() - 60_000,
      },
    });

    const cardUpdateMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("cardkit chart spec rejected"))
      .mockResolvedValueOnce({ code: 0, msg: "success" });
    const msgReplyMock = vi.fn();
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { update: cardUpdateMock } } },
        im: { message: { create: vi.fn(), reply: msgReplyMock } },
      },
    } as any);

    const chartReply = [
      "按月变更分布：",
      "```vchart",
      JSON.stringify({
        type: "bar",
        data: [{ id: "d", values: [{ month: "2026-07", count: 141 }] }],
        xField: "month",
        yField: "count",
      }),
      "```",
    ].join("\n");

    try {
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, payload: { text: chartReply } },
        { channelId: "feishu", accountId: "bill-sentinel", conversationId: "chat:oc_chart_fb", sessionKey: sk },
      );
      const res = await feishuOutbound.sendText!({
        cfg: prodCfg,
        to: "chat:oc_chart_fb",
        text: chartReply,
        accountId: "bill-sentinel",
        threadId: "omt_chart_1",
      });

      expect(res.messageId).toBe("om_card_chart_fb_1");
      expect(cardUpdateMock).toHaveBeenCalledTimes(2);
      expect((cardUpdateMock.mock.calls[0][0] as any).data.sequence).toBe(21);
      expect((cardUpdateMock.mock.calls[1][0] as any).data.sequence).toBe(22);
      expect((cardUpdateMock.mock.calls[0][0] as any).data.card.data).toContain('"tag":"chart"');
      expect((cardUpdateMock.mock.calls[1][0] as any).data.card.data).not.toContain('"tag":"chart"');
      expect(msgReplyMock).not.toHaveBeenCalled();

      const store = new FeedbackStore({ databasePath: dbPath, cleanupEnabled: false });
      try {
        const seqRow = (store as any).db
          .prepare("SELECT last_sequence FROM feedback_card_sequences WHERE turn_id = ?")
          .get(chartTurnId);
        expect(seqRow?.last_sequence).toBe(22);
      } finally {
        store.close();
      }
    } finally {
      closeFeedbackStores();
    }
  });

  it("Gap 2: finalizes card with explicit error when recovery fails, and preserves record if a second gateway shutdown interrupts recovery", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_err_rec:thread:omt_err_1";
    saveRestartRecoveryCard({
      sessionKey: sk,
      accountId: "bill-sentinel",
      chatId: "oc_err_rec",
      threadId: "omt_err_1",
      replyInThread: true,
      cardId: "card_err_rec_1",
      cardMessageId: "om_card_err_rec_1",
      sequence: 7,
      resolvedFooter: { status: true, elapsed: true, sessionId: true },
      sessionId: "sess-err-rec",
      createdAt: Date.now() - 90_000,
      abortedAt: Date.now() - 20_000,
    });

    const cardUpdateMock = vi.fn(async () => ({ code: 0, msg: "success" }));
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { update: cardUpdateMock } } },
      },
    } as any);

    // During a second gateway shutdown, do NOT consume or mark the recovery card as failed
    markGatewayStopping();
    const skipped = await finalizeRestartRecoveryFailure({
      sessionKey: sk,
      runId: "run-err-1",
      error: "AbortError: gateway shutting down",
      cfg: dummyCfg,
    });
    expect(skipped).toBe(false);
    expect(cardUpdateMock).not.toHaveBeenCalled();
    expect(findRestartRecoveryCard({ sessionKey: sk })).toBeDefined();

    // Reset stopping flag -> genuine recovery failure updates card in place with isError and consumes record
    _resetRestartCardRecoveryForTesting(storeFile);
    const finalized = await finalizeRestartRecoveryFailure({
      sessionKey: sk,
      runId: "run-err-1",
      error: "Upstream model timeout after 60s",
      cfg: dummyCfg,
    });
    expect(finalized).toBe(true);
    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    expect((cardUpdateMock.mock.calls[0][0] as any).data.sequence).toBe(8);
    const errCardStr = (cardUpdateMock.mock.calls[0][0] as any).data.card.data;
    expect(errCardStr).toContain("服务重启后的自动恢复排查失败");
    expect(errCardStr).toContain("Upstream model timeout after 60s");
    expect(errCardStr).toContain("出错");
    expect(findRestartRecoveryCard({ sessionKey: sk })).toBeUndefined();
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
