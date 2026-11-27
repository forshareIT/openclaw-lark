---
name: feishu-channel-rules
description: |
  Lark/Feishu channel Markdown rendering rules. Always active in Lark conversations.
alwaysActive: true
---

# Lark / Feishu Channel Rendering Rules

## Formatting Capabilities

- Feishu CardKit v2 natively renders **Markdown tables** (`| col | col |`), fenced code blocks with language tags, ordered/unordered lists, bold/italic/strikethrough, links, and horizontal rules (`---`).
- In Feishu CardKit Markdown, keep Chinese punctuation (such as `：`, `，`, `。`) OUTSIDE `**bold**` markers (write `**当前边界**：`, not `**当前边界：**`) so bold renders cleanly.
- Standard Markdown headings `#` / `##` / `###` are automatically normalized to `####` / `#####` by the channel outbound formatter before card delivery.
- Match response structure and depth to the user's question: use clear structure, bullet lists, tables, and concrete evidence whenever conducting analysis, troubleshooting, or reporting multi-item results — in both direct messages and group/topic chats.

## Reference

- For Feishu-specific Markdown extensions (`<at>`, `<font>`, `<text_tag>`, `<person>`, `<number_tag>`), refer to `references/markdown-syntax.md`.
