import { beforeEach, describe, expect, it, vi } from "vitest";

const mediaMocks = vi.hoisted(() => ({
  uploadAndSendMediaLark: vi.fn(),
}));

const sdkCreateMock = vi.hoisted(() => vi.fn());
const sdkReplyMock = vi.hoisted(() => vi.fn());

vi.mock("../src/messaging/outbound/media", () => ({
  uploadAndSendMediaLark: mediaMocks.uploadAndSendMediaLark,
}));

vi.mock("../src/core/lark-client", () => ({
  LarkClient: {
    fromCfg: () => ({
      sdk: {
        im: {
          message: {
            create: sdkCreateMock,
            reply: sdkReplyMock,
          },
        },
      },
    }),
  },
}));

vi.mock("../src/core/accounts", () => ({
  getLarkAccount: () => ({
    accountId: "assembly-test",
    configured: true,
    enabled: true,
    config: {},
  }),
  getEnabledLarkAccounts: () => [
    {
      accountId: "assembly-test",
      configured: true,
      enabled: true,
      config: {},
    },
  ],
}));

import { isSafeHttpMediaUrl } from "../src/messaging/outbound/media-url-utils";
import { sendMediaLark } from "../src/messaging/outbound/deliver";
import { feishuMessageActions } from "../src/messaging/outbound/actions";

describe("local media path leak prevention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sdkCreateMock.mockResolvedValue({ code: 0, data: { message_id: "om_fallback", chat_id: "oc_test" } });
    sdkReplyMock.mockResolvedValue({ code: 0, data: { message_id: "om_reply_fallback", chat_id: "oc_test" } });
  });

  it("isSafeHttpMediaUrl accepts only explicit http(s) URLs and rejects all local/non-HTTP paths", () => {
    expect(isSafeHttpMediaUrl("https://example.com/chart.png")).toBe(true);
    expect(isSafeHttpMediaUrl("http://example.com/a/b?x=1")).toBe(true);
    expect(isSafeHttpMediaUrl("<https://example.com/chart.png>")).toBe(true);

    expect(isSafeHttpMediaUrl("/opt/tiger/app/runtime/openclaw/media/outbound/ec2.jpg")).toBe(false);
    expect(isSafeHttpMediaUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeHttpMediaUrl("./ec2-reconcile.html")).toBe(false);
    expect(isSafeHttpMediaUrl("relative/path.png")).toBe(false);
    expect(isSafeHttpMediaUrl("C:\\Users\\demo\\secret.txt")).toBe(false);
    expect(isSafeHttpMediaUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isSafeHttpMediaUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpMediaUrl("")).toBe(false);
  });

  it("sendMediaLark suppresses text-link fallback and throws for denied local paths", async () => {
    const localPath = "/opt/tiger/app/runtime/openclaw/media/outbound/ec2-reconcile-preview.jpg";
    mediaMocks.uploadAndSendMediaLark.mockRejectedValueOnce(
      new Error(`[feishu-media] Local file access denied for "${localPath}": mediaLocalRoots is not configured.`),
    );

    await expect(
      sendMediaLark({
        cfg: { channels: { feishu: {} } } as any,
        to: "oc_test",
        mediaUrl: localPath,
        accountId: "assembly-test",
      }),
    ).rejects.toThrow("Local file access denied");

    expect(sdkCreateMock).not.toHaveBeenCalled();
    expect(sdkReplyMock).not.toHaveBeenCalled();
  });

  it("sendMediaLark suppresses text-link fallback for relative and file:// paths", async () => {
    for (const badPath of ["file:///opt/tiger/secrets/devbox.json", "./report.html"]) {
      mediaMocks.uploadAndSendMediaLark.mockRejectedValueOnce(new Error("denied"));
      await expect(
        sendMediaLark({
          cfg: { channels: { feishu: {} } } as any,
          to: "oc_test",
          mediaUrl: badPath,
          accountId: "assembly-test",
        }),
      ).rejects.toThrow("denied");
    }
    expect(sdkCreateMock).not.toHaveBeenCalled();
    expect(sdkReplyMock).not.toHaveBeenCalled();
  });

  it("sendMediaLark still falls back to clickable text link for remote https URLs", async () => {
    const remoteUrl = "https://example.com/public-chart.png";
    mediaMocks.uploadAndSendMediaLark.mockRejectedValueOnce(new Error("upstream timeout"));

    const res = await sendMediaLark({
      cfg: { channels: { feishu: {} } } as any,
      to: "oc_test",
      mediaUrl: remoteUrl,
      accountId: "assembly-test",
    });

    expect(res.messageId).toBe("om_fallback");
    expect(res.warning).toContain(remoteUrl);
    expect(sdkCreateMock).toHaveBeenCalledTimes(1);
    const payload = JSON.stringify(sdkCreateMock.mock.calls[0]?.[0] ?? {});
    expect(payload).toContain(remoteUrl);
  });

  it("deliverMedia action suppresses text-link fallback and does not leak local path in error", async () => {
    const localPath = "/opt/tiger/app/runtime/secrets/devbox.json";
    mediaMocks.uploadAndSendMediaLark.mockRejectedValueOnce(new Error("Local file access denied"));

    const result: any = await feishuMessageActions.handleAction!({
      action: "send",
      params: {
        to: "oc_test",
        media: localPath,
      },
      cfg: { channels: { feishu: {} } } as any,
      accountId: "assembly-test",
    } as any);

    expect(sdkCreateMock).not.toHaveBeenCalled();
    expect(sdkReplyMock).not.toHaveBeenCalled();
    const text = JSON.stringify(result);
    expect(text).toContain("\"ok\":false");
    expect(text).not.toContain(localPath);
    expect(text).not.toContain("devbox.json");
  });
});
