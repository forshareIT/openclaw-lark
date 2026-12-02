import { describe, expect, it, vi } from "vitest";
import { StreamingCardController } from "../src/card/streaming-card-controller";
import { formatFooterRuntimeSegments } from "../src/card/builder";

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
    ...overrides,
  } as any);
  return ctrl;
}

describe("Pi multi-call footer context ratio merge", () => {
  it("merges fresh session-store totalTokens/contextTokens when Pi llm_output has turn-summed cacheRead and store has last-call cacheRead", async () => {
    const ctrl = makeController();
    // Exact values observed from real session 43209ce9 (ark-google/gemini-4-neon, 16 calls)
    ctrl.runFooterMetrics = {
      sessionId: "43209ce9-3cfb-4656-90c9-7dfdc539369b",
      model: "ark-google/gemini-4-neon",
      inputTokens: 352800,
      outputTokens: 32930,
      cacheRead: 994928,
      cacheWrite: 0,
    };
    ctrl.loadFooterSessionMetrics = vi.fn(async () => ({
      sessionId: "43209ce9-3cfb-4656-90c9-7dfdc539369b",
      model: "gemini-4-neon",
      inputTokens: 352800,
      outputTokens: 32930,
      cacheRead: 141612,
      cacheWrite: 0,
      totalTokens: 150620,
      totalTokensFresh: true,
      contextTokens: 1048576,
    }));

    const metrics = await ctrl.getRawFooterSessionMetrics();
    expect(metrics).toMatchObject({
      sessionId: "43209ce9-3cfb-4656-90c9-7dfdc539369b",
      inputTokens: 352800,
      outputTokens: 32930,
      cacheRead: 994928,
      totalTokens: 150620,
      totalTokensFresh: true,
      contextTokens: 1048576,
    });

    const segments = formatFooterRuntimeSegments({
      footer: { status: true, elapsed: true, tokens: true, cache: true, context: true, model: true },
      elapsedMs: 651_000,
      metrics,
    });
    expect(segments.detailZh).toContain("缓存读取 995k (74%)");
    expect(segments.detailEn).toContain("Cache read 995k (74%)");
    expect(segments.detailZh).toContain("上下文 151k/1.0m (14%)");
  });

  it("still merges on single-call Pi turns where store cacheRead equals observed cacheRead (including 0)", async () => {
    const ctrl = makeController();
    ctrl.runFooterMetrics = {
      sessionId: "bc682ec5-0000-0000-0000-000000000000",
      model: "ark-google/gemini-4-neon",
      inputTokens: 19491,
      outputTokens: 41,
      cacheRead: 0,
      cacheWrite: 0,
    };
    ctrl.loadFooterSessionMetrics = vi.fn(async () => ({
      sessionId: "bc682ec5-0000-0000-0000-000000000000",
      model: "gemini-4-neon",
      inputTokens: 19491,
      outputTokens: 41,
      cacheRead: 0,
      totalTokens: 19532,
      totalTokensFresh: true,
      contextTokens: 1048576,
    }));

    const metrics = await ctrl.getRawFooterSessionMetrics();
    expect(metrics.totalTokens).toBe(19532);
    expect(metrics.totalTokensFresh).toBe(true);
    expect(metrics.contextTokens).toBe(1048576);
  });

  it("rejects stale store records when inputTokens or outputTokens differ, or when store cacheRead exceeds observed cacheRead", async () => {
    // Case 1: stale inputTokens from earlier turn
    const ctrl1 = makeController();
    ctrl1.runFooterMetrics = {
      sessionId: "sess-1",
      model: "ark-google/gemini-4-neon",
      inputTokens: 50000,
      outputTokens: 3000,
      cacheRead: 100000,
    };
    ctrl1.loadFooterSessionMetrics = vi.fn(async () => ({
      sessionId: "sess-1",
      model: "gemini-4-neon",
      inputTokens: 40000,
      outputTokens: 3000,
      cacheRead: 20000,
      totalTokens: 60000,
      totalTokensFresh: true,
      contextTokens: 1048576,
    }));
    const m1 = await ctrl1.getRawFooterSessionMetrics();
    expect(m1.totalTokens).toBeUndefined();
    expect(m1.contextTokens).toBeUndefined();

    // Case 2: store cacheRead > observed cacheRead (impossible for last-call <= turn-sum)
    const ctrl2 = makeController();
    ctrl2.runFooterMetrics = {
      sessionId: "sess-2",
      model: "ark-google/gemini-4-neon",
      inputTokens: 50000,
      outputTokens: 3000,
      cacheRead: 10000,
    };
    ctrl2.loadFooterSessionMetrics = vi.fn(async () => ({
      sessionId: "sess-2",
      model: "gemini-4-neon",
      inputTokens: 50000,
      outputTokens: 3000,
      cacheRead: 25000,
      totalTokens: 75000,
      totalTokensFresh: true,
      contextTokens: 1048576,
    }));
    const m2 = await ctrl2.getRawFooterSessionMetrics();
    expect(m2.totalTokens).toBeUndefined();
    expect(m2.contextTokens).toBeUndefined();

    // Case 3: totalTokensFresh !== true
    const ctrl3 = makeController();
    ctrl3.runFooterMetrics = {
      sessionId: "sess-3",
      model: "ark-google/gemini-4-neon",
      inputTokens: 50000,
      outputTokens: 3000,
      cacheRead: 100000,
    };
    ctrl3.loadFooterSessionMetrics = vi.fn(async () => ({
      sessionId: "sess-3",
      model: "gemini-4-neon",
      inputTokens: 50000,
      outputTokens: 3000,
      cacheRead: 20000,
      totalTokens: 70000,
      totalTokensFresh: false,
      contextTokens: 1048576,
    }));
    const m3 = await ctrl3.getRawFooterSessionMetrics();
    expect(m3.totalTokens).toBeUndefined();
    expect(m3.contextTokens).toBeUndefined();
  });
});
