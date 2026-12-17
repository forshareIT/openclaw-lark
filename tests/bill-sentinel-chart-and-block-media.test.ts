import { beforeEach, describe, expect, it, vi } from "vitest";

const cardkitMocks = vi.hoisted(() => ({
  createCardEntity: vi.fn(),
  sendCardByCardId: vi.fn(),
  streamCardContent: vi.fn(),
  setCardStreamingMode: vi.fn(),
  updateCardKitCard: vi.fn(),
  updateCardElement: vi.fn(),
  convertMarkdownCards: vi.fn(),
}));

vi.mock("../src/card/cardkit.js", () => cardkitMocks);

import { buildCardContent, toCardKit2 } from "../src/card/builder";
import {
  buildMarkdownAndChartElements,
  cardHasChartElements,
  stripVChartFencesForSummary,
} from "../src/card/chart-elements";
import { StreamingCardController } from "../src/card/streaming-card-controller";
import { buildMarkdownCard } from "../src/messaging/outbound/send";

const SAMPLE_BAR_SPEC = JSON.stringify({
  type: "bar",
  title: { visible: true, text: "单位成本对比 (CNY)" },
  data: [
    {
      id: "cost",
      values: [
        { name: "2026-09", value: 86.06 },
        { name: "2026-10", value: 73.67 },
      ],
    },
  ],
  xField: "name",
  yField: "value",
});

function makeController(overrides: Record<string, unknown> = {}) {
  const ctrl: any = new StreamingCardController({
    cfg: { channels: { feishu: {} } },
    accountId: "assembly-test",
    chatId: "oc_test",
    agentId: "bill-sentinel",
    sessionKey: "agent:bill-sentinel:feishu:assembly-test:direct:ou_test",
    replyToMessageId: "om_src",
    replyInThread: false,
    progressDisplay: "live-and-collapsed",
    nativeProgress: true,
    bufferFinalUntilComplete: true,
    toolUseDisplay: { mode: "on", showToolUse: true, showToolResultDetails: false, showFullPaths: false },
    resolvedFooter: { status: true, elapsed: true, tokens: false, cache: false, context: false, model: false, sessionId: false },
    ...overrides,
  });
  ctrl.cardKit.cardMessageId = "om_card_1";
  ctrl.cardKit.cardKitCardId = "card_v2_1";
  ctrl.cardKit.originalCardKitCardId = "card_v2_1";
  ctrl.phase = "streaming";
  return ctrl;
}

describe("CardKit 2.0 VChart chart-elements", () => {
  it("lifts valid ```vchart and ```feishu-chart blocks into CardKit 2.0 chart elements", () => {
    const md = [
      "### 结论",
      "",
      "```vchart",
      SAMPLE_BAR_SPEC,
      "```",
      "",
      "下面看占比：",
      "",
      "```feishu-chart",
      JSON.stringify({
        aspect_ratio: "4:3",
        color_theme: "rainbow",
        preview: false,
        height: "320px",
        chart_spec: {
          type: "pie",
          data: [{ id: "share", values: [{ k: "A", v: 75 }, { k: "B", v: 25 }] }],
          categoryField: "k",
          valueField: "v",
        },
      }),
      "```",
    ].join("\n");

    const elements = buildMarkdownAndChartElements(md);
    expect(elements).toHaveLength(4);
    expect(elements[0]!.tag).toBe("markdown");
    expect(elements[1]).toMatchObject({
      tag: "chart",
      element_id: "vchart_0",
      aspect_ratio: "16:9",
      color_theme: "brand",
      preview: true,
      height: "auto",
      chart_spec: { type: "bar" },
    });
    expect(elements[2]!.tag).toBe("markdown");
    expect(elements[3]).toMatchObject({
      tag: "chart",
      element_id: "vchart_1",
      aspect_ratio: "4:3",
      color_theme: "rainbow",
      preview: false,
      height: "320px",
      chart_spec: { type: "pie" },
    });

    const complete = buildCardContent("complete", { text: md, showToolUse: false });
    const v2 = toCardKit2(complete);
    expect(cardHasChartElements(v2)).toBe(true);
    expect(v2.config.summary?.content).toContain("图表");
    expect(v2.config.summary?.content).not.toContain('"xField"');

    const staticCard = buildMarkdownCard(md);
    expect(cardHasChartElements(staticCard)).toBe(true);
    expect(cardHasChartElements(buildMarkdownCard(md, { disableCharts: true }))).toBe(false);
  });

  it("preserves malformed, unknown-type, nested, and >4 vchart blocks as markdown without throwing", () => {
    const nested = [
      "示例写法：",
      "````markdown",
      "```vchart",
      SAMPLE_BAR_SPEC,
      "```",
      "````",
      "",
      "```vchart",
      "{not-valid-json",
      "```",
      "",
      "```vchart",
      JSON.stringify({ type: "unsupported3D", data: [{ values: [] }] }),
      "```",
    ].join("\n");

    const els = buildMarkdownAndChartElements(nested);
    expect(els).toHaveLength(1);
    expect(els[0]!.tag).toBe("markdown");

    const fiveCharts = Array.from({ length: 5 }, (_, idx) => `图 ${idx + 1}\n\`\`\`vchart\n${SAMPLE_BAR_SPEC}\n\`\`\``).join("\n\n");
    const capped = buildMarkdownAndChartElements(fiveCharts);
    const chartEls = capped.filter((el) => el.tag === "chart");
    expect(chartEls).toHaveLength(4);
    expect(stripVChartFencesForSummary(`说明\n\`\`\`vchart\n${SAMPLE_BAR_SPEC}\n\`\`\``)).toContain("[图表]");
  });

  it("auto-populates nodeKey for sankey specs with string link endpoints while preserving explicit nodeKey and numeric indices", () => {
    const sankeyMissingNodeKey = JSON.stringify({
      type: "sankey",
      data: [
        {
          id: "sankey_macro",
          values: [
            {
              nodes: [{ nodeName: "收L1·视频架构" }, { nodeName: "收L2·视频中台" }],
              links: [{ source: "收L1·视频架构", target: "收L2·视频中台", value: 32.9 }],
            },
          ],
        },
      ],
      categoryField: "nodeName",
      sourceField: "source",
      targetField: "target",
      valueField: "value",
    });

    const sankeySplitDatasets = JSON.stringify({
      type: "sankey",
      data: [
        { id: "nodes", values: [{ id: "A" }, { id: "B" }] },
        { id: "links", values: [{ from: "A", to: "B", val: 10 }] },
      ],
      sourceField: "from",
      targetField: "to",
      valueField: "val",
    });

    const sankeyNumericIndex = JSON.stringify({
      type: "sankey",
      data: [
        {
          values: {
            nodes: [{ nodeName: "A" }, { nodeName: "B" }],
            links: [{ source: 0, target: 1, value: 10 }],
          },
        },
      ],
      categoryField: "nodeName",
      valueField: "value",
    });

    const sankeyExplicitKey = JSON.stringify({
      type: "sankey",
      nodeKey: "customId",
      data: [
        {
          values: [
            {
              nodes: [{ customId: "n1", label: "A" }, { customId: "n2", label: "B" }],
              links: [{ source: "n1", target: "n2", value: 5 }],
            },
          ],
        },
      ],
      categoryField: "label",
      valueField: "value",
    });

    const md = [
      `\`\`\`vchart\n${sankeyMissingNodeKey}\n\`\`\``,
      `\`\`\`vchart\n${sankeySplitDatasets}\n\`\`\``,
      `\`\`\`vchart\n${sankeyNumericIndex}\n\`\`\``,
      `\`\`\`vchart\n${sankeyExplicitKey}\n\`\`\``,
    ].join("\n\n");

    const chartEls = buildMarkdownAndChartElements(md).filter((el) => el.tag === "chart");
    expect(chartEls).toHaveLength(4);
    expect(chartEls[0]!.chart_spec.nodeKey).toBe("nodeName");
    expect(chartEls[1]!.chart_spec.nodeKey).toBe("id");
    expect(chartEls[2]!.chart_spec.nodeKey).toBeUndefined();
    expect(chartEls[3]!.chart_spec.nodeKey).toBe("customId");
  });

  it("degrades blank-rendering charts cleanly into Markdown tables when render validator fails", () => {
    const brokenBar = JSON.stringify({
      type: "bar",
      title: { visible: true, text: "成本对比" },
      data: [{ values: [{ month: "2026-10", cost: 12.3 }, { month: "2026-11", cost: 15.8 }] }],
      xField: "month",
      yField: "wrong_field",
    });
    const md = `### 摘要\n\n\`\`\`vchart\n${brokenBar}\n\`\`\`\n\n结尾说明`;

    const els = buildMarkdownAndChartElements(md, {
      validateSpec: () => ({
        available: true,
        ok: false,
        renderedPrimitives: 0,
        issues: ["chart rendered 0 visible data primitives (blank canvas)"],
      }),
    });

    expect(els.filter((el) => el.tag === "chart")).toHaveLength(0);
    expect(els).toHaveLength(1);
    const content = (els[0] as { content: string }).content;
    expect(content).toContain("**成本对比**");
    expect(content).toContain("| month | cost |");
    expect(content).toContain("2026-11");
    expect(content).not.toContain('"wrong_field"');
  });
});

describe("Buffered block MEDIA: candidate retention & chart fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cardkitMocks.setCardStreamingMode.mockResolvedValue(undefined);
    cardkitMocks.updateCardKitCard.mockResolvedValue(undefined);
  });

  it("retains block text + media URLs when OpenClaw deduplicates MEDIA:-bearing replies out of final", async () => {
    const ctrl = makeController();
    const answer = "### 结论\n\n这是带本地图表的完整答复，含对比数据 73.67 CNY。";
    const mediaPath = "/opt/tiger/app/runtime/openclaw/media/outbound/feishu_chart_demo.png";

    await ctrl.noteBufferedBlockMediaCandidate(answer, [mediaPath]);
    ctrl.markFullyComplete();

    const pendingMedia = ctrl.consumePendingBufferedMediaUrls();
    expect(pendingMedia).toEqual([mediaPath]);
    ctrl.markMediaDelivered(false);

    await ctrl.onIdle();

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(1);
    const finalCard = cardkitMocks.updateCardKitCard.mock.calls[0]![0].card;
    const bodyText = JSON.stringify(finalCard.body.elements);
    expect(bodyText).toContain("73.67 CNY");
    expect(bodyText).not.toContain("未生成可展示的最终答复");
  });

  it("clears buffered block media text and URLs when CompletionGuard rejects or fallback resets attempt", async () => {
    const ctrl = makeController();
    await ctrl.noteBufferedBlockMediaCandidate("我先帮你查一下，稍等。", ["/tmp/draft.png"]);
    ctrl.setCompletionGuardState({ status: "revising", reason: "promise-only" });

    expect(ctrl.consumePendingBufferedMediaUrls()).toEqual([]);
    expect(ctrl.hasPendingFinalText()).toBe(false);

    await ctrl.noteBufferedBlockMediaCandidate("Attempt 1 draft", ["/tmp/a1.png"]);
    ctrl.beginFreshAttemptState("run-2");
    expect(ctrl.consumePendingBufferedMediaUrls()).toEqual([]);
    expect(ctrl.hasPendingFinalText()).toBe(false);
  });

  it("retries final card update without charts if Feishu CardKit rejects a chart element", async () => {
    const ctrl = makeController();
    const answer = `### 趋势\n\n\`\`\`vchart\n${SAMPLE_BAR_SPEC}\n\`\`\``;
    await ctrl.onDeliver({ text: answer }, "final");
    ctrl.markFullyComplete();

    cardkitMocks.updateCardKitCard
      .mockRejectedValueOnce(new Error("cardkit 200570 invalid chart spec"))
      .mockResolvedValueOnce(undefined);

    await ctrl.onIdle();

    expect(cardkitMocks.updateCardKitCard).toHaveBeenCalledTimes(2);
    const firstCard = cardkitMocks.updateCardKitCard.mock.calls[0]![0].card;
    const retryCard = cardkitMocks.updateCardKitCard.mock.calls[1]![0].card;
    expect(cardHasChartElements(firstCard)).toBe(true);
    expect(cardHasChartElements(retryCard)).toBe(false);
    expect(JSON.stringify(retryCard.body.elements)).toContain("单位成本对比");
  });
});
