import { describe, expect, it } from "vitest";
import {
  normalizeCommonMarkBoldFlanking,
  optimizeMarkdownStyle,
} from "../src/card/markdown-style";

describe("CommonMark CJK bold flanking normalizer", () => {
  it("fixes the exact 754a9510 group-thread broken bold patterns", () => {
    const raw = [
      "**结论：**本次超时告警并非今日突发故障或队列资源不足，而是**线上 SQL 的 Java UDF 逐行全量规则匹配计算过重 + 月末扫描窗口扩张（已达 152 天）**导致单 Task 耗时达 1.5~4.3 小时，再叠加 **Executor 频繁异常退出（心跳超时 / OOM / 混部驱逐）引发 5,845 次 Task 失败重算** 所致。",
      "",
      "**范围：**CN Dorado 项目 `cn_10866` 任务 `[hsql]治理团队账单明细-2025`",
      "**置信度：**高",
      "**证据状态：**实时证据已验证",
      "",
      "1. **当前应急（立即可做）：**继续观察实例 `7825478572` 自然完成。",
      "2. **短期止血（需任务负责人确认后再改配置）：**降低单 Executor 并发度。",
    ].join("\n");

    const out = optimizeMarkdownStyle(raw, 2);

    expect(out).toContain("**结论：** 本次超时告警");
    expect(out).toContain("（已达 152 天）** 导致单 Task");
    expect(out).toContain("**范围：** CN Dorado 项目");
    expect(out).toContain("**置信度：** 高");
    expect(out).toContain("**证据状态：** 实时证据已验证");
    expect(out).toContain("1. **当前应急（立即可做）：** 继续观察实例");
    expect(out).toContain("2. **短期止血（需任务负责人确认后再改配置）：** 降低单 Executor");
    // Already-valid spans should not receive double spaces
    expect(out).toContain("再叠加 **Executor 频繁异常退出（心跳超时 / OOM / 混部驱逐）引发 5,845 次 Task 失败重算** 所致。");
    expect(out).not.toContain("**  ");
  });

  it("fixes opening punctuation-adjacent bold (left-flanking failures) and bold inline code", () => {
    expect(normalizeCommonMarkBoldFlanking("再叠加**（心跳超时）**所致")).toBe(
      "再叠加 **（心跳超时）** 所致",
    );
    expect(normalizeCommonMarkBoldFlanking("输出**「关键结果」**完成")).toBe(
      "输出 **「关键结果」** 完成",
    );
    expect(normalizeCommonMarkBoldFlanking("查看**`bill_date`**范围")).toBe(
      "查看 **`bill_date`** 范围",
    );
    expect(normalizeCommonMarkBoldFlanking("**`OOMKilled`（`-12011`）**107 次")).toBe(
      "**`OOMKilled`（`-12011`）** 107 次",
    );
  });

  it("preserves already valid bold, fenced code blocks, inline code, and triple asterisks", () => {
    const valid = "进度 **99.998%（48,812 / 48,813）**，建议**继续等待**。";
    expect(normalizeCommonMarkBoldFlanking(valid)).toBe(valid);

    const withCode = [
      "内联代码 `**范围：**高` 不能改动。",
      "```python",
      'msg = "**置信度：**高"',
      "```",
      "**置信度：**高",
    ].join("\n");
    const out = optimizeMarkdownStyle(withCode, 2);
    expect(out).toContain("`**范围：**高`");
    expect(out).toContain('msg = "**置信度：**高"');
    expect(out).toContain("\n**置信度：** 高");

    // Must not corrupt `***bold italic***` or arithmetic `2 ** 3`
    expect(normalizeCommonMarkBoldFlanking("保留 ***斜体加粗*** 和 2 ** 3 表达式")).toBe(
      "保留 ***斜体加粗*** 和 2 ** 3 表达式",
    );
  });

  it("handles markdown table cells with bold colon labels cleanly", () => {
    const table = "| 项目 | 说明 |\n| --- | --- |\n| **任务：**名称 | **状态：**运行中 |";
    const out = normalizeCommonMarkBoldFlanking(table);
    expect(out).toBe("| 项目 | 说明 |\n| --- | --- |\n| **任务：** 名称 | **状态：** 运行中 |");
  });
});
