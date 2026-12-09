import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LarkClient } from "../src/core/lark-client";
import {
  evaluateFeishuReplyPayloadSending,
  feishuOutbound,
  isBareOpenClawToolSummaryLabel,
  isInternalYieldDiagnosticWarning,
  isNonCardBlockToolSummary,
} from "../src/messaging/outbound/outbound";
import { _resetThreadRootCacheForTesting } from "../src/messaging/outbound/deliver";
import {
  _resetRestartCardRecoveryForTesting,
} from "../src/card/restart-card-recovery";
import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
} from "../src/card/streaming-card-controller";
import {
  _resetBackgroundTaskCardForTesting,
  clearBackgroundTaskCard,
  findBackgroundTaskCard,
  hasRunBackgroundContinuation,
  noteRunStarted,
  observeBackgroundContinuationToolResult,
  observeBackgroundContinuationToolStart,
  recordSessionKeyIdentity,
  scheduleBackgroundTaskCardIdleFinalize,
} from "../src/card/background-task-card";

const dummyCfg = { channels: { feishu: {} } } as any;

describe("background task outbound noise suppression (custom.17)", () => {
  beforeEach(() => {
    _resetActiveControllerRegistryForTesting();
    _resetRestartCardRecoveryForTesting(null);
    _resetBackgroundTaskCardForTesting(null);
    _resetThreadRootCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("identifies bare OpenClaw tool summary labels and yield diagnostic warnings without false positives", () => {
    expect(isBareOpenClawToolSummaryLabel("Exec")).toBe(true);
    expect(isBareOpenClawToolSummaryLabel("Yield")).toBe(true);
    expect(isBareOpenClawToolSummaryLabel("Process")).toBe(true);
    expect(isBareOpenClawToolSummaryLabel("Read")).toBe(true);
    expect(isBareOpenClawToolSummaryLabel("🛠️ Exec")).toBe(true);
    expect(isBareOpenClawToolSummaryLabel("**Yield**")).toBe(true);
    expect(isBareOpenClawToolSummaryLabel("`Process`")).toBe(true);
    expect(isNonCardBlockToolSummary("Read: /opt/tiger/bill-sentinel/skills/foo.md")).toBe(true);
    expect(isNonCardBlockToolSummary("Process: poll cool-sho")).toBe(true);

    // Must NOT suppress normal user-facing replies
    expect(isBareOpenClawToolSummaryLabel("已完成重跑")).toBe(false);
    expect(isBareOpenClawToolSummaryLabel("OK")).toBe(false);
    expect(isBareOpenClawToolSummaryLabel("Exec 任务已全部重跑成功")).toBe(false);
    expect(isNonCardBlockToolSummary("124148834 与 123813668 均已重跑成功")).toBe(false);
    expect(isNonCardBlockToolSummary("Exec\n已完成")).toBe(false);

    expect(
      isInternalYieldDiagnosticWarning("⚠️ Turn yielded without a continuation source. Send a message to resume."),
    ).toBe(true);
    expect(
      isInternalYieldDiagnosticWarning(
        "关于 `⚠️ Turn yielded without a continuation source. Send a message to resume.` 的说明：\n这是内部提示。",
      ),
    ).toBe(false);
  });

  it("suppresses leaked block-kind Exec/Yield labels and yield diagnostics in reply_payload_sending", () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:topic:omt_topic_1";

    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "block", channel: "feishu", sessionKey: sk, runId: "run-bg-1", payload: { text: "Exec" } },
        { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_non_card_tool_summary_suppressed" });

    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "block", channel: "feishu", sessionKey: sk, runId: "run-bg-1", payload: { text: "Yield" } },
        { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_non_card_tool_summary_suppressed" });

    expect(
      evaluateFeishuReplyPayloadSending(
        {
          kind: "block",
          channel: "feishu",
          sessionKey: sk,
          runId: "run-bg-1",
          payload: { text: "Read: /opt/tiger/bill-sentinel/secret.txt" },
        },
        { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_non_card_tool_summary_suppressed" });

    expect(
      evaluateFeishuReplyPayloadSending(
        {
          kind: "final",
          channel: "feishu",
          sessionKey: sk,
          runId: "run-bg-1",
          payload: { text: "⚠️ Turn yielded without a continuation source. Send a message to resume." },
        },
        { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toEqual({ cancel: true, reason: "feishu_internal_yield_diagnostic_suppressed" });

    // Suppressing yield diagnostic preserves the continuation signal for the run
    expect(hasRunBackgroundContinuation({ sessionKey: sk, runId: "run-bg-1" })).toBe(true);
  });

  it("drops bare tool labels and yield diagnostics in feishuOutbound defense-in-depth guards", async () => {
    const createMock = vi.fn();
    const replyMock = vi.fn();
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: { im: { message: { create: createMock, reply: replyMock } } },
    } as any);

    const r1 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "Exec",
      accountId: "default",
      threadId: "omt_1",
    });
    const r2 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "⚠️ Turn yielded without a continuation source. Send a message to resume.",
      accountId: "default",
      threadId: "omt_1",
    });
    const r3 = await feishuOutbound.sendPayload!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      payload: { text: "Yield" },
      accountId: "default",
      threadId: "omt_1",
    });
    const r4 = await feishuOutbound.sendMedia!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: "⚠️ Turn yielded without a continuation source. Send a message to resume.",
      mediaUrl: undefined as any,
      accountId: "default",
      threadId: "omt_1",
    });

    expect(r1.messageId).toBe("");
    expect(r2.messageId).toBe("");
    expect(r3.messageId).toBe("");
    expect(r4.messageId).toBe("");
    expect(createMock).not.toHaveBeenCalled();
    expect(replyMock).not.toHaveBeenCalled();
  });
});

describe("Mode A: single live-updating background task tracker card", () => {
  let tmpDir: string;
  let storeFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-bg-tracker-"));
    storeFile = path.join(tmpDir, "background-task-cards.json");
    _resetActiveControllerRegistryForTesting();
    _resetRestartCardRecoveryForTesting(null);
    _resetBackgroundTaskCardForTesting(storeFile, { idleFinalizeDelayMs: 30 });
    _resetThreadRootCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetBackgroundTaskCardForTesting(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates one CardKit tracker card in-thread, updates it in place across stages, collapses history, keeps exact sessionId, and flips green on completion", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_1:topic:omt_topic_99";
    const nativeSessionId = "091c98ae-1a42-4c98-be3f-970175986b40";
    recordSessionKeyIdentity(sk, nativeSessionId);

    const createdCards: any[] = [];
    const updatedCards: Array<{ cardId: string; seq: number; card: any }> = [];

    const cardCreateMock = vi.fn(async (req: any) => {
      createdCards.push(JSON.parse(req.data.data));
      return { code: 0, msg: "success", data: { card_id: "card_bg_tracker_1" } };
    });
    const cardUpdateMock = vi.fn(async (req: any) => {
      updatedCards.push({
        cardId: req.path.card_id,
        seq: req.data.sequence,
        card: JSON.parse(req.data.card.data),
      });
      return { code: 0, msg: "success" };
    });
    const msgCreateMock = vi.fn();
    const msgReplyMock = vi.fn(async () => ({
      data: { message_id: "om_tracker_msg_1", chat_id: "oc_group_1" },
    }));
    const msgListMock = vi.fn(async () => ({
      data: { items: [{ message_id: "om_topic_root_99" }] },
    }));

    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { create: cardCreateMock, update: cardUpdateMock } } },
        im: {
          message: { create: msgCreateMock, reply: msgReplyMock },
          v1: { message: { list: msgListMock } },
        },
      },
    } as any);

    // --- Stage 1: background callback #1 spawns another background exec + yields ---
    noteRunStarted({ sessionKey: sk, runId: "run-bg-1", sessionId: nativeSessionId });
    observeBackgroundContinuationToolStart(
      { toolName: "exec", params: { command: "watch.sh", background: true }, runId: "run-bg-1" },
      { sessionKey: sk, runId: "run-bg-1", sessionId: nativeSessionId },
    );
    observeBackgroundContinuationToolResult(
      {
        toolName: "exec",
        toolCallId: "tc-1",
        result: { details: { status: "running", sessionId: "faint-em" } },
        runId: "run-bg-1",
      },
      { sessionKey: sk, runId: "run-bg-1", sessionId: nativeSessionId },
    );
    observeBackgroundContinuationToolStart(
      { toolName: "sessions_yield", params: {}, runId: "run-bg-1" },
      { sessionKey: sk, runId: "run-bg-1", sessionId: nativeSessionId },
    );

    const stage1Text = "124148834 与 123813668 均已重跑成功，正在等待下一级 ADS 任务 124224471 完成。";
    expect(
      evaluateFeishuReplyPayloadSending(
        { kind: "final", channel: "feishu", sessionKey: sk, runId: "run-bg-1", payload: { text: stage1Text } },
        { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
      ),
    ).toBeUndefined();

    const r1 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: stage1Text,
      accountId: "default",
      threadId: "omt_topic_99",
    });

    expect(r1.messageId).toBe("om_tracker_msg_1");
    expect(cardCreateMock).toHaveBeenCalledTimes(1);
    expect(cardUpdateMock).toHaveBeenCalledTimes(0);
    expect(msgCreateMock).not.toHaveBeenCalled();
    expect(msgListMock).toHaveBeenCalledTimes(1);
    expect(msgReplyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: "om_topic_root_99" },
        data: expect.objectContaining({
          msg_type: "interactive",
          reply_in_thread: true,
          content: JSON.stringify({ type: "card", data: { card_id: "card_bg_tracker_1" } }),
        }),
      }),
    );

    expect(createdCards[0].schema).toBe("2.0");
    expect(createdCards[0].header.template).toBe("blue");
    expect(createdCards[0].header.title.i18n_content.zh_cn).toBe("后台任务追踪 · 进行中");
    expect(JSON.stringify(createdCards[0].body.elements)).toContain(`会话 ID：${nativeSessionId}`);
    expect(JSON.stringify(createdCards[0].body.elements)).toContain(`Session ID: ${nativeSessionId}`);
    expect(JSON.stringify(createdCards[0].body.elements)).not.toContain(`\`${nativeSessionId}\``);
    expect(createdCards[0].body.elements.some((el: any) => el.tag === "collapsible_panel")).toBe(false);

    // Persisted active record exists
    const activeAfterStage1 = findBackgroundTaskCard({ sessionKey: sk });
    expect(activeAfterStage1?.cardId).toBe("card_bg_tracker_1");
    expect(activeAfterStage1?.sequence).toBe(1);
    expect(activeAfterStage1?.status).toBe("running");

    // --- Stage 2: background callback #2 triggers final watcher and yields ---
    noteRunStarted({ sessionKey: sk, runId: "run-bg-2", sessionId: nativeSessionId });
    observeBackgroundContinuationToolStart(
      { toolName: "sessions_yield", params: {}, runId: "run-bg-2" },
      { sessionKey: sk, runId: "run-bg-2", sessionId: nativeSessionId },
    );

    const stage2Text = "124224471 已重跑成功，正在等待下游 124222993 完成。";
    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, runId: "run-bg-2", payload: { text: stage2Text } },
      { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
    );
    const r2 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: stage2Text,
      accountId: "default",
      threadId: "omt_topic_99",
    });

    expect(r2.messageId).toBe("om_tracker_msg_1");
    expect(cardCreateMock).toHaveBeenCalledTimes(1); // Still only 1 card created!
    expect(msgReplyMock).toHaveBeenCalledTimes(1); // Still only 1 IM message sent!
    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    expect(updatedCards[0].cardId).toBe("card_bg_tracker_1");
    expect(updatedCards[0].seq).toBe(2);
    expect(updatedCards[0].card.header.template).toBe("blue");
    const stage2Panel = updatedCards[0].card.body.elements.find((el: any) => el.tag === "collapsible_panel");
    expect(stage2Panel).toBeDefined();
    expect(stage2Panel.expanded).toBe(false);
    expect(stage2Panel.header.title.i18n_content.zh_cn).toContain("历史阶段记录（1 步）");

    // --- Stage 3 (Final): background callback #3 completes with NO further yield/exec ---
    noteRunStarted({ sessionKey: sk, runId: "run-bg-3", sessionId: nativeSessionId });
    const stage3Text = "全部重跑已完成：124222993 已成功产出 2026-11-26 分区数据。";
    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, runId: "run-bg-3", payload: { text: stage3Text } },
      { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_1", sessionKey: sk },
    );
    const r3 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_1",
      text: stage3Text,
      accountId: "default",
      threadId: "omt_topic_99",
    });

    expect(r3.messageId).toBe("om_tracker_msg_1");
    expect(cardCreateMock).toHaveBeenCalledTimes(1);
    expect(msgReplyMock).toHaveBeenCalledTimes(1);
    expect(cardUpdateMock).toHaveBeenCalledTimes(2);
    expect(updatedCards[1].seq).toBe(3);
    expect(updatedCards[1].card.header.template).toBe("green");
    expect(updatedCards[1].card.header.title.i18n_content.zh_cn).toBe("后台任务追踪 · 已完成");
    expect(updatedCards[1].card.header.icon.token).toBe("yes_filled");
    const finalPanel = updatedCards[1].card.body.elements.find((el: any) => el.tag === "collapsible_panel");
    expect(finalPanel.header.title.i18n_content.zh_cn).toContain("历史阶段记录（2 步）");
    expect(JSON.stringify(updatedCards[1].card.body.elements)).toContain(nativeSessionId);
    expect(JSON.stringify(updatedCards[1].card.body.elements)).toContain("共 3 阶段");

    // Retired after terminal completion so future background chains start a fresh card
    expect(findBackgroundTaskCard({ sessionKey: sk })).toBeUndefined();
  });

  it("clears pending background exec when polled to completion in the same run (marks green completed, not stuck running)", async () => {
    const sk = "agent:bill-sentinel:feishu:direct:ou_user_1";
    noteRunStarted({ sessionKey: sk, runId: "run-same-1", sessionId: "sess-1" });
    observeBackgroundContinuationToolStart(
      { toolName: "exec", params: { command: "fast.sh", background: true }, runId: "run-same-1" },
      { sessionKey: sk, runId: "run-same-1" },
    );
    observeBackgroundContinuationToolResult(
      {
        toolName: "exec",
        toolCallId: "tc-fast",
        result: { details: { status: "running", sessionId: "fast-bg" } },
        runId: "run-same-1",
      },
      { sessionKey: sk, runId: "run-same-1" },
    );
    expect(hasRunBackgroundContinuation({ sessionKey: sk, runId: "run-same-1" })).toBe(true);

    observeBackgroundContinuationToolResult(
      {
        toolName: "process",
        params: { action: "poll", sessionId: "fast-bg" },
        result: { details: { status: "completed" } },
        runId: "run-same-1",
      },
      { sessionKey: sk, runId: "run-same-1" },
    );
    expect(hasRunBackgroundContinuation({ sessionKey: sk, runId: "run-same-1" })).toBe(false);
  });

  it("renders orange attention header when background task finishes with an explicit failure warning", async () => {
    const sk = "agent:bill-sentinel:feishu:direct:ou_user_2";
    const createdCards: any[] = [];
    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: {
          v1: {
            card: {
              create: vi.fn(async (req: any) => {
                createdCards.push(JSON.parse(req.data.data));
                return { code: 0, msg: "success", data: { card_id: "card_attention_1" } };
              }),
            },
          },
        },
        im: {
          message: {
            create: vi.fn(async () => ({ data: { message_id: "om_att_1", chat_id: "oc_dm_2" } })),
          },
        },
      },
    } as any);

    const errText = "⚠️ Agent failed before reply: upstream Dorado API timeout";
    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, runId: "run-err", payload: { text: errText } },
      { channelId: "feishu", accountId: "default", conversationId: "user:ou_user_2", sessionKey: sk },
    );
    const res = await feishuOutbound.sendPayload!({
      cfg: dummyCfg,
      to: "user:ou_user_2",
      payload: { text: errText },
      accountId: "default",
    });
    expect(res.messageId).toBe("om_att_1");
    expect(createdCards[0].header.template).toBe("orange");
    expect(createdCards[0].header.title.i18n_content.zh_cn).toBe("后台任务追踪 · 需关注");
    expect(createdCards[0].header.icon.token).toBe("warning_filled");
  });

  it("auto-finalizes a running tracker card to completed when agent_end succeeds silently without further continuation", async () => {
    const sk = "agent:bill-sentinel:feishu:direct:ou_user_3";
    const updatedCards: any[] = [];

    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: {
          v1: {
            card: {
              create: vi.fn(async () => ({ code: 0, msg: "success", data: { card_id: "card_idle_1" } })),
              update: vi.fn(async (req: any) => {
                updatedCards.push(JSON.parse(req.data.card.data));
                return { code: 0, msg: "success" };
              }),
            },
          },
        },
        im: {
          message: {
            create: vi.fn(async () => ({ data: { message_id: "om_idle_1", chat_id: "oc_dm_3" } })),
          },
        },
      },
    } as any);

    noteRunStarted({ sessionKey: sk, runId: "run-idle-1", sessionId: "sess-idle-1" });
    evaluateFeishuReplyPayloadSending(
      { kind: "block", channel: "feishu", sessionKey: sk, runId: "run-idle-1", payload: { text: "阶段检查已完成" } },
      { channelId: "feishu", accountId: "default", conversationId: "user:ou_user_3", sessionKey: sk },
    );
    await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "user:ou_user_3",
      text: "阶段检查已完成",
      accountId: "default",
    });

    expect(findBackgroundTaskCard({ sessionKey: sk })?.status).toBe("running");

    // Agent ends cleanly without continuation and without another final payload
    scheduleBackgroundTaskCardIdleFinalize({ sessionKey: sk, runId: "run-idle-1" });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(updatedCards).toHaveLength(1);
    expect(updatedCards[0].header.template).toBe("green");
    expect(updatedCards[0].header.title.i18n_content.zh_cn).toBe("后台任务追踪 · 已完成");
    expect(findBackgroundTaskCard({ sessionKey: sk })).toBeUndefined();
  });

  it("recreates tracker card if updateCardKitCard fails and falls back to sendTextLark if createCardEntity fails", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_fb:thread:om_root_fb";
    let createCount = 0;
    const cardCreateMock = vi.fn(async () => {
      createCount += 1;
      if (createCount === 1) return { code: 0, msg: "success", data: { card_id: "card_stale_1" } };
      throw new Error("cardkit temporarily unavailable");
    });
    const cardUpdateMock = vi.fn(async () => {
      throw new Error("card expired");
    });
    const msgReplyMock = vi.fn(async (req: any) => ({
      data: {
        message_id: req.data.msg_type === "interactive" ? "om_card_1" : "om_text_fallback",
        chat_id: "oc_group_fb",
      },
    }));

    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { create: cardCreateMock, update: cardUpdateMock } } },
        im: { message: { reply: msgReplyMock, create: vi.fn() } },
      },
    } as any);

    // First send creates running card
    evaluateFeishuReplyPayloadSending(
      { kind: "block", channel: "feishu", sessionKey: sk, runId: "r1", payload: { text: "步骤 1" } },
      { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_fb", sessionKey: sk },
    );
    await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_fb",
      text: "步骤 1",
      accountId: "default",
      threadId: "om_root_fb",
    });

    // Second send: update fails -> recreate fails -> falls back safely to in-thread sendTextLark
    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, runId: "r2", payload: { text: "最终结果" } },
      { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_fb", sessionKey: sk },
    );
    const res = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_group_fb",
      text: "最终结果",
      accountId: "default",
      threadId: "om_root_fb",
    });

    expect(cardUpdateMock).toHaveBeenCalledTimes(1);
    expect(cardCreateMock).toHaveBeenCalledTimes(2);
    expect(res.messageId).toBe("om_text_fallback");
    expect(msgReplyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: { message_id: "om_root_fb" },
        data: expect.objectContaining({ msg_type: "post", reply_in_thread: true }),
      }),
    );
  });

  it("does NOT wrap proactive sends without routeHint or active StreamingCardController turns", async () => {
    const cardCreateMock = vi.fn();
    const msgCreateMock = vi.fn(async () => ({ data: { message_id: "om_plain_1", chat_id: "oc_proactive" } }));

    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { create: cardCreateMock } } },
        im: { message: { create: msgCreateMock } },
      },
    } as any);

    // 1. No routeHint (proactive message tool send)
    const r1 = await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_proactive",
      text: "主动通知消息",
      accountId: "default",
    });
    expect(r1.messageId).toBe("om_plain_1");
    expect(cardCreateMock).not.toHaveBeenCalled();

    // 2. Active StreamingCardController owns the turn -> skips tracker card
    const sk = "agent:bill-sentinel:feishu:group:oc_proactive";
    const ctrl = new StreamingCardController({
      cfg: dummyCfg,
      accountId: "default",
      chatId: "oc_proactive",
      agentId: "bill-sentinel",
      sessionKey: sk,
      replyToMessageId: "om_root",
      replyInThread: false,
      progressDisplay: "live-and-collapsed",
      nativeProgress: true,
      bufferFinalUntilComplete: true,
      toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
      resolvedFooter: { status: true, elapsed: true, tokens: true, cache: true, context: true, model: true, sessionId: true },
      completionGuard: { enabled: true },
    } as any);
    _registerActiveControllerForTesting(ctrl, sk, "run-fg");

    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, runId: "run-fg", payload: { text: "前台消息" } },
      { channelId: "feishu", accountId: "default", conversationId: "chat:oc_proactive", sessionKey: sk },
    );
    await feishuOutbound.sendText!({
      cfg: dummyCfg,
      to: "chat:oc_proactive",
      text: "前台消息",
      accountId: "default",
    });
    expect(cardCreateMock).not.toHaveBeenCalled();

    // 3. clearBackgroundTaskCard removes active tracker on /new or /reset
    clearBackgroundTaskCard({ sessionKey: sk, accountId: "default", chatId: "oc_proactive" });
    expect(findBackgroundTaskCard({ sessionKey: sk })).toBeUndefined();
  });

  it("enforces fail-closed thread isolation when omt_* root cannot be resolved during tracker card send", async () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_group_iso:topic:omt_unresolvable";
    const cardCreateMock = vi.fn(async () => ({ code: 0, msg: "success", data: { card_id: "card_iso_1" } }));
    const msgCreateMock = vi.fn();
    const msgReplyMock = vi.fn();
    const msgListMock = vi.fn(async () => ({ data: { items: [] } }));

    vi.spyOn(LarkClient, "fromCfg").mockReturnValue({
      sdk: {
        cardkit: { v1: { card: { create: cardCreateMock } } },
        im: {
          message: { create: msgCreateMock, reply: msgReplyMock },
          v1: { message: { list: msgListMock } },
        },
      },
    } as any);

    evaluateFeishuReplyPayloadSending(
      { kind: "final", channel: "feishu", sessionKey: sk, runId: "r-iso", payload: { text: "绝不能发到主群" } },
      { channelId: "feishu", accountId: "default", conversationId: "chat:oc_group_iso", sessionKey: sk },
    );

    await expect(
      feishuOutbound.sendText!({
        cfg: dummyCfg,
        to: "chat:oc_group_iso",
        text: "绝不能发到主群",
        accountId: "default",
        threadId: "omt_unresolvable",
      }),
    ).rejects.toThrow(/Refusing to broadcast thread-scoped Feishu message/i);

    expect(msgCreateMock).not.toHaveBeenCalled();
    expect(msgReplyMock).not.toHaveBeenCalled();
  });
});
