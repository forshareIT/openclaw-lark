/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Parse fenced `vchart` / `feishu-chart` blocks in Markdown answers into
 * Feishu CardKit 2.0 native `chart` (VChart) elements, interleaved with
 * `markdown` elements.
 *
 * Invalid or oversized specs degrade silently back to ordinary Markdown code
 * blocks so a malformed LLM spec never drops or breaks a reply.
 */

import { optimizeMarkdownStyle } from './markdown-style.js';

const MAX_CHARTS_PER_CARD = 4;
const MAX_SPEC_JSON_CHARS = 32_768;

const ALLOWED_ASPECT_RATIOS = new Set(['1:1', '2:1', '4:3', '16:9']);
const ALLOWED_COLOR_THEMES = new Set(['brand', 'rainbow', 'complementary', 'converse', 'primary']);
const SUPPORTED_VCHART_TYPES = new Set([
  'area',
  'bar',
  'boxPlot',
  'circularProgress',
  'common',
  'correlation',
  'funnel',
  'gauge',
  'heatmap',
  'histogram',
  'indicator',
  'line',
  'linearProgress',
  'liquid',
  'pie',
  'radar',
  'rangeArea',
  'rangeColumn',
  'rose',
  'sankey',
  'scatter',
  'sequence',
  'sunburst',
  'treemap',
  'waterfall',
  'wordCloud',
]);

export interface FeishuChartElement {
  tag: 'chart';
  element_id: string;
  aspect_ratio: string;
  color_theme: string;
  preview: boolean;
  height: string;
  chart_spec: Record<string, unknown>;
}

export interface FeishuMarkdownElement {
  tag: 'markdown';
  content: string;
}

export type FeishuBodyElement = FeishuMarkdownElement | FeishuChartElement;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeHeight(value: unknown): string {
  if (typeof value !== 'string') return 'auto';
  const trimmed = value.trim();
  if (trimmed === 'auto') return 'auto';
  const match = /^(\d{2,4})px$/.exec(trimmed);
  if (!match) return 'auto';
  const px = Number(match[1]);
  if (!Number.isFinite(px) || px < 120 || px > 1200) return 'auto';
  return `${px}px`;
}

function hasValidVChartData(data: unknown): boolean {
  if (Array.isArray(data)) {
    return data.length > 0 && data.every((item) => isPlainObject(item));
  }
  return isPlainObject(data);
}

function extractSankeyNodesAndLinks(
  data: unknown,
): { nodes: Record<string, unknown>[]; links: Record<string, unknown>[] } | null {
  const datasets = Array.isArray(data) ? data : isPlainObject(data) ? [data] : [];
  let nodes: Record<string, unknown>[] | null = null;
  let links: Record<string, unknown>[] | null = null;

  for (const ds of datasets) {
    if (!isPlainObject(ds)) continue;
    const values = ds.values;
    // Shape A: data: [{ values: [{ nodes: [...], links: [...] }] }]
    if (Array.isArray(values) && values.length > 0 && isPlainObject(values[0])) {
      const first = values[0];
      if (Array.isArray(first.nodes) && Array.isArray(first.links)) {
        const nodeObjs = first.nodes.filter(isPlainObject);
        const linkObjs = first.links.filter(isPlainObject);
        if (nodeObjs.length > 0 && linkObjs.length > 0) {
          return { nodes: nodeObjs, links: linkObjs };
        }
      }
      // Shape C: split datasets [{ id: 'nodes', values: [...] }, { id: 'links', values: [...] }]
      if (ds.id === 'nodes') {
        nodes = values.filter(isPlainObject);
      } else if (ds.id === 'links') {
        links = values.filter(isPlainObject);
      }
    } else if (isPlainObject(values) && Array.isArray(values.nodes) && Array.isArray(values.links)) {
      // Shape B: data: [{ values: { nodes: [...], links: [...] } }]
      const nodeObjs = values.nodes.filter(isPlainObject);
      const linkObjs = values.links.filter(isPlainObject);
      if (nodeObjs.length > 0 && linkObjs.length > 0) {
        return { nodes: nodeObjs, links: linkObjs };
      }
    }
  }

  if (nodes && nodes.length > 0 && links && links.length > 0) {
    return { nodes, links };
  }
  return null;
}

/**
 * VChart / VGrammar SankeyLayout indexes `data.nodes` by numeric array index
 * when `nodeKey` is omitted; string `links[].source` / `links[].target` values
 * silently miss `nodeMap` and drop every link (leaving a blank canvas with
 * only the title). Auto-fill `nodeKey` when string endpoints match a node field.
 */
function normalizeSankeySpec(spec: Record<string, unknown>): Record<string, unknown> {
  const existingNodeKey = spec.nodeKey;
  if (
    (typeof existingNodeKey === 'string' && existingNodeKey.trim().length > 0) ||
    typeof existingNodeKey === 'number'
  ) {
    return spec;
  }

  const extracted = extractSankeyNodesAndLinks(spec.data);
  if (!extracted) return spec;

  const sourceField =
    typeof spec.sourceField === 'string' && spec.sourceField.trim() ? spec.sourceField.trim() : 'source';
  const targetField =
    typeof spec.targetField === 'string' && spec.targetField.trim() ? spec.targetField.trim() : 'target';

  const endpointStrings = new Set<string>();
  for (const link of extracted.links) {
    const src = link[sourceField];
    const tgt = link[targetField];
    if (typeof src === 'string' && src.length > 0) endpointStrings.add(src);
    if (typeof tgt === 'string' && tgt.length > 0) endpointStrings.add(tgt);
  }
  if (endpointStrings.size === 0) {
    // Numeric index links (0, 1, 2...) work natively without nodeKey.
    return spec;
  }

  const candidates: string[] = [];
  if (typeof spec.categoryField === 'string' && spec.categoryField.trim()) {
    candidates.push(spec.categoryField.trim());
  }
  for (const fallback of ['nodeName', 'name', 'id', 'key']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }

  for (const candidate of candidates) {
    const matches = extracted.nodes.some((node) => {
      const val = node[candidate];
      return typeof val === 'string' && endpointStrings.has(val);
    });
    if (matches) {
      return {
        ...spec,
        nodeKey: candidate,
      };
    }
  }

  return spec;
}

function parseVChartFenceBody(rawBody: string, chartIndex: number): FeishuChartElement | null {
  const trimmed = rawBody.trim();
  if (!trimmed || trimmed.length > MAX_SPEC_JSON_CHARS) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  let chartSpec: unknown;
  let aspectRatio = '16:9';
  let colorTheme = 'brand';
  let preview = true;
  let height = 'auto';

  if (isPlainObject(parsed.chart_spec)) {
    chartSpec = parsed.chart_spec;
    if (typeof parsed.aspect_ratio === 'string' && ALLOWED_ASPECT_RATIOS.has(parsed.aspect_ratio.trim())) {
      aspectRatio = parsed.aspect_ratio.trim();
    }
    if (typeof parsed.color_theme === 'string' && ALLOWED_COLOR_THEMES.has(parsed.color_theme.trim())) {
      colorTheme = parsed.color_theme.trim();
    }
    if (typeof parsed.preview === 'boolean') {
      preview = parsed.preview;
    }
    height = normalizeHeight(parsed.height);
  } else {
    chartSpec = parsed;
  }

  if (!isPlainObject(chartSpec)) return null;
  const chartType = typeof chartSpec.type === 'string' ? chartSpec.type.trim() : '';
  if (!chartType || !SUPPORTED_VCHART_TYPES.has(chartType)) return null;
  if (!hasValidVChartData(chartSpec.data)) return null;

  const normalizedSpec = chartType === 'sankey' ? normalizeSankeySpec(chartSpec) : chartSpec;

  return {
    tag: 'chart',
    element_id: `vchart_${chartIndex}`,
    aspect_ratio: aspectRatio,
    color_theme: colorTheme,
    preview,
    height,
    chart_spec: normalizedSpec,
  };
}

interface ParsedSegment {
  kind: 'markdown' | 'chart';
  text?: string;
  element?: FeishuChartElement;
}

function parseMarkdownWithVCharts(text: string): { segments: ParsedSegment[]; chartCount: number } {
  const lines = text.split('\n');
  const segments: ParsedSegment[] = [];
  let mdLines: string[] = [];
  let chartCount = 0;

  let inOtherFence = false;
  let otherFenceChar = '';
  let otherFenceLen = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (inOtherFence) {
      mdLines.push(line);
      const closeMatch = new RegExp(`^ {0,3}${otherFenceChar}{${otherFenceLen},}\\s*$`).exec(line);
      if (closeMatch) {
        inOtherFence = false;
        otherFenceChar = '';
        otherFenceLen = 0;
      }
      i += 1;
      continue;
    }

    const vchartOpen = /^ {0,3}(`{3,})\s*(vchart|feishu-chart)\s*$/i.exec(line);
    if (vchartOpen && chartCount < MAX_CHARTS_PER_CARD) {
      const fenceLen = vchartOpen[1]!.length;
      const closeRe = new RegExp(`^ {0,3}\`{${fenceLen},}\\s*$`);
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (closeRe.test(lines[j]!)) {
          closeIdx = j;
          break;
        }
      }

      if (closeIdx !== -1) {
        const body = lines.slice(i + 1, closeIdx).join('\n');
        const chartElement = parseVChartFenceBody(body, chartCount);
        if (chartElement) {
          if (mdLines.length > 0) {
            segments.push({ kind: 'markdown', text: mdLines.join('\n') });
            mdLines = [];
          }
          segments.push({ kind: 'chart', element: chartElement });
          chartCount += 1;
          i = closeIdx + 1;
          continue;
        }
      }
      // Malformed or unclosed vchart block: keep as normal markdown code block.
      mdLines.push(line);
      inOtherFence = true;
      otherFenceChar = '`';
      otherFenceLen = fenceLen;
      i += 1;
      continue;
    }

    const otherOpen = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (otherOpen) {
      inOtherFence = true;
      otherFenceChar = otherOpen[1]![0]!;
      otherFenceLen = otherOpen[1]!.length;
    }

    mdLines.push(line);
    i += 1;
  }

  if (mdLines.length > 0) {
    segments.push({ kind: 'markdown', text: mdLines.join('\n') });
  }

  return { segments, chartCount };
}

/**
 * Convert Markdown text into CardKit 2.0 body elements, lifting valid
 * ```vchart / ```feishu-chart blocks into native Feishu `chart` elements.
 */
export function buildMarkdownAndChartElements(
  text: string,
  options: {
    disableCharts?: boolean;
    optimizeMarkdown?: (input: string) => string;
  } = {},
): FeishuBodyElement[] {
  const optimize = options.optimizeMarkdown ?? ((s: string) => optimizeMarkdownStyle(s));
  if (options.disableCharts === true || !/```+\s*(?:vchart|feishu-chart)\b/i.test(text)) {
    return [
      {
        tag: 'markdown',
        content: optimize(text),
      },
    ];
  }

  const { segments, chartCount } = parseMarkdownWithVCharts(text);
  if (chartCount === 0) {
    return [
      {
        tag: 'markdown',
        content: optimize(text),
      },
    ];
  }

  const elements: FeishuBodyElement[] = [];
  for (const seg of segments) {
    if (seg.kind === 'chart' && seg.element) {
      elements.push(seg.element);
      continue;
    }
    const content = (seg.text ?? '').replace(/^\n+|\n+$/g, '');
    if (content.trim()) {
      elements.push({
        tag: 'markdown',
        content: optimize(content),
      });
    }
  }

  if (elements.length === 0) {
    return [{ tag: 'markdown', content: optimize(text) }];
  }
  return elements;
}

/**
 * Strip valid vchart/feishu-chart JSON fences when constructing the chat
 * feed summary preview so users do not see raw JSON in the session list.
 */
export function stripVChartFencesForSummary(text: string): string {
  if (!/```+\s*(?:vchart|feishu-chart)\b/i.test(text)) return text;
  const { segments, chartCount } = parseMarkdownWithVCharts(text);
  if (chartCount === 0) return text;
  return segments
    .map((seg) => (seg.kind === 'chart' ? '[图表]' : (seg.text ?? '')))
    .join('\n');
}

/**
 * Return true if a v1 or v2 card object contains at least one native `chart` element.
 */
export function cardHasChartElements(card: unknown): boolean {
  if (!isPlainObject(card)) return false;
  const elements = Array.isArray(card.elements)
    ? card.elements
    : isPlainObject(card.body) && Array.isArray(card.body.elements)
      ? card.body.elements
      : [];
  return elements.some((el) => isPlainObject(el) && el.tag === 'chart');
}
