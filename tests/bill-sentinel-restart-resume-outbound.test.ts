import { beforeEach, describe, expect, it } from "vitest";
import { isValidFeishuMessageId } from "../src/core/targets";
import {
  resolveFeishuSendContext,
  shouldSuppressFeishuOutboundToolPayload,
} from "../src/messaging/outbound/outbound";
import { feishuPlugin } from "../src/channel/plugin";
import {
  StreamingCardController,
  _registerActiveControllerForTesting,
  _resetActiveControllerRegistryForTesting,
} from "../src/card/streaming-card-controller";

const dummyCfg = { channels: { feishu: {} } } as any;

describe("Feishu open_message_id validation", () => {
  it("accepts real om_* message IDs (including synthetic suffixes) and rejects UUIDs and omt_* thread IDs", () => {
    expect(isValidFeishuMessageId("om_x100b7ffbbbccf0e50ce822f9c668136")).toBe(true);
    expect(isValidFeishuMessageId("om_abc123:auth-complete")).toBe(true);
    expect(isValidFeishuMessageId("b56f9918-bf4b-480d-89f2-2aefca21ea23")).toBe(false);
    expect(isValidFeishuMessageId("omt_thread_123")).toBe(false);
    expect(isValidFeishuMessageId("")).toBe(false);
    expect(isValidFeishuMessageId(undefined)).toBe(false);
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

  it("does not pass omt_* thread IDs as replyToMessageId when replyToId is an invalid UUID", () => {
    const ctx = resolveFeishuSendContext({
      cfg: dummyCfg,
      to: "chat:oc_13ff0762c3d689cf5b1375ca811e7f85",
      replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
      threadId: "omt_thread_1",
    });

    expect(ctx.replyToMessageId).toBeUndefined();
    expect(ctx.replyInThread).toBe(true);
    expect(ctx.threadId).toBe("omt_thread_1");
  });

  it("preserves explicit valid om_* replyToId over threadId", () => {
    const ctx = resolveFeishuSendContext({
      cfg: dummyCfg,
      to: "chat:oc_13ff0762c3d689cf5b1375ca811e7f85",
      replyToId: "om_child_reply_1",
      threadId: "om_root_thread_1",
    });

    expect(ctx.replyToMessageId).toBe("om_child_reply_1");
    expect(ctx.replyInThread).toBe(true);
    expect(ctx.threadId).toBe("om_root_thread_1");
  });

  it("threading.resolveReplyTransport sanitizes synthetic UUID replyToId before durable queuing", () => {
    const resolveTransport = (feishuPlugin.threading as any)?.resolveReplyTransport;
    expect(typeof resolveTransport).toBe("function");

    const res1 = resolveTransport({
      cfg: dummyCfg,
      replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
      threadId: "om_x100b7ffbbbccf0e50ce822f9c668136",
    });
    expect(res1).toEqual({
      replyToId: "om_x100b7ffbbbccf0e50ce822f9c668136",
      threadId: "om_x100b7ffbbbccf0e50ce822f9c668136",
    });

    const res2 = resolveTransport({
      cfg: dummyCfg,
      replyToId: "b56f9918-bf4b-480d-89f2-2aefca21ea23",
      threadId: undefined,
    });
    expect(res2).toEqual({ replyToId: null });
  });
});

describe("reply_payload_sending tool-summary suppression for non-card Feishu runs", () => {
  beforeEach(() => {
    _resetActiveControllerRegistryForTesting();
  });

  it("suppresses raw Exec / Read / Skill Read tool payloads during restart-resume (no active StreamingCardController)", () => {
    const suppressed = shouldSuppressFeishuOutboundToolPayload(
      {
        kind: "tool",
        channel: "feishu",
        sessionKey: "agent:bill-sentinel:feishu:group:oc_13ff0762:thread:om_root",
        runId: "caba705e-90a5-4f55-8bee-abbbca98ceac",
        payload: {
          text: "Read: lines 200-289 from /opt/tiger/knowledge_ext/gitProjects/bill_java/HiveToChServiceImpl.java",
        },
      },
      { channelId: "feishu", sessionKey: "agent:bill-sentinel:feishu:group:oc_13ff0762:thread:om_root" },
    );
    expect(suppressed).toBe(true);
  });

  it("allows tool payloads when an active StreamingCardController owns the Feishu session", () => {
    const sk = "agent:bill-sentinel:feishu:group:oc_13ff0762:thread:om_root";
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

    const suppressed = shouldSuppressFeishuOutboundToolPayload(
      {
        kind: "tool",
        channel: "feishu",
        sessionKey: sk,
        runId: "run-active-card",
        payload: { text: "Exec" },
      },
      { channelId: "feishu", sessionKey: sk, runId: "run-active-card" },
    );
    expect(suppressed).toBe(false);
  });

  it("never suppresses final/block replies, non-Feishu channels, media, or execApproval payloads", () => {
    expect(
      shouldSuppressFeishuOutboundToolPayload({
        kind: "final",
        channel: "feishu",
        sessionKey: "agent:bill-sentinel:feishu:group:oc_13ff0762",
        payload: { text: "结论：..." },
      }),
    ).toBe(false);

    expect(
      shouldSuppressFeishuOutboundToolPayload({
        kind: "tool",
        channel: "slack",
        sessionKey: "agent:bill-sentinel:slack:channel:C123",
        payload: { text: "Exec" },
      }),
    ).toBe(false);

    expect(
      shouldSuppressFeishuOutboundToolPayload({
        kind: "tool",
        channel: "feishu",
        sessionKey: "agent:bill-sentinel:feishu:group:oc_13ff0762",
        payload: { text: "Approval required", channelData: { execApproval: { id: "apr_1" } } },
      }),
    ).toBe(false);
  });
});
