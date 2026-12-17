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

import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import { optimizeMarkdownStyle } from './markdown-style.js';

const DEFAULT_VCHART_MODULE_PATH = '/opt/tiger/image-deps/vchart/node_modules/@visactor/vchart';
const MAX_FALLBACK_TABLE_ROWS = 15;
const MAX_FALLBACK_TABLE_COLS = 6;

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

export interface VChartRenderCheckResult {
  available: boolean;
  ok: boolean;
  renderedPrimitives?: number;
  issues?: string[];
}

export type VChartSpecValidator = (spec: Record<string, unknown>) => VChartRenderCheckResult;

interface CachedVChartEngine {
  loaded: boolean;
  VChartCtor: (new (spec: unknown, options: Record<string, unknown>) => {
    renderSync: () => void;
    getChart: () => { getAllSeries?: () => Array<{ type?: string; getMarks?: () => Array<{ name?: string; type?: string; getProduct?: () => { elements?: unknown[] } | null }> }> } | null;
    release: () => void;
  }) | null;
}

const cachedEngine: CachedVChartEngine = { loaded: false, VChartCtor: null };

function loadVChartCtor(): CachedVChartEngine['VChartCtor'] {
  if (cachedEngine.loaded) return cachedEngine.VChartCtor;
  cachedEngine.loaded = true;
  const candidate = (process.env.OPENCLAW_VCHART_MODULE_PATH || DEFAULT_VCHART_MODULE_PATH).trim();
  if (!candidate || !fs.existsSync(candidate)) {
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req(candidate) as { VChart?: CachedVChartEngine['VChartCtor']; default?: CachedVChartEngine['VChartCtor'] };
    cachedEngine.VChartCtor = mod?.VChart ?? mod?.default ?? null;
  } catch {
    cachedEngine.VChartCtor = null;
  }
  return cachedEngine.VChartCtor;
}

function createHeadlessStubCanvas(width = 600, height = 400): Record<string, unknown> {
  const noop = () => undefined;
  const ctx: Record<string, unknown> = {
    canvas: null,
    save: noop, restore: noop, scale: noop, rotate: noop, translate: noop,
    transform: noop, setTransform: noop, resetTransform: noop,
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
    bezierCurveTo: noop, quadraticCurveTo: noop, arc: noop, arcTo: noop,
    ellipse: noop, rect: noop, clip: noop, fill: noop, stroke: noop,
    clearRect: noop, fillRect: noop, strokeRect: noop, fillText: noop, strokeText: noop,
    measureText: (t: unknown) => ({ width: String(t ?? '').length * 7, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createPattern: () => ({}),
    setLineDash: noop, getLineDash: () => [],
    drawImage: noop, getImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData: noop,
    isPointInPath: () => false, isPointInStroke: () => false,
    font: '12px sans-serif', fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, globalAlpha: 1,
  };
  const canvas: Record<string, unknown> = {
    width,
    height,
    style: {},
    getContext: () => ctx,
    addEventListener: noop,
    removeEventListener: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height, right: width, bottom: height }),
  };
  ctx.canvas = canvas;
  return canvas;
}

function isVRenderElementRendered(el: unknown): boolean {
  const elem = el as { getGraphicItem?: () => unknown } | null;
  const gi = (typeof elem?.getGraphicItem === 'function' ? elem.getGraphicItem() : el) as {
    type?: string;
    attribute?: Record<string, unknown>;
    AABBBounds?: { x1?: number; y1?: number; x2?: number; y2?: number };
  } | null;
  if (!gi) return false;
  const a = gi.attribute ?? {};
  if (a.visible === false || (a.fillOpacity === 0 && a.strokeOpacity === 0)) return false;
  if (gi.type === 'arc') {
    const startAngle = typeof a.startAngle === 'number' ? a.startAngle : 0;
    const endAngle = typeof a.endAngle === 'number' ? a.endAngle : 0;
    const outerRadius = typeof a.outerRadius === 'number' ? a.outerRadius : 0;
    const innerRadius = typeof a.innerRadius === 'number' ? a.innerRadius : 0;
    const da = Math.abs(endAngle - startAngle);
    const dr = Math.abs(outerRadius - innerRadius);
    return Number.isFinite(da) && da > 1e-6 && Number.isFinite(dr) && dr > 0;
  }
  if (gi.type === 'line' || gi.type === 'area') {
    const pts = Array.isArray(a.points) ? a.points : [];
    const segs = Array.isArray(a.segments) ? a.segments : [];
    const allPts = pts.length > 0 ? pts : segs.flatMap((s: unknown) => (isPlainObject(s) && Array.isArray(s.points) ? s.points : []));
    return allPts.some((p: unknown) => isPlainObject(p) && p.defined !== false && typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y));
  }
  if (gi.type === 'symbol') {
    return typeof a.x === 'number' && Number.isFinite(a.x) && typeof a.y === 'number' && Number.isFinite(a.y);
  }
  if (gi.type === 'rect') {
    const w = typeof a.width === 'number'
      ? Math.abs(a.width)
      : (typeof a.x1 === 'number' && typeof a.x === 'number' ? Math.abs(a.x1 - a.x) : Number.NaN);
    const h = typeof a.height === 'number'
      ? Math.abs(a.height)
      : (typeof a.y1 === 'number' && typeof a.y === 'number' ? Math.abs(a.y1 - a.y) : Number.NaN);
    return Number.isFinite(w) && Number.isFinite(h) && (w > 0 || h > 0);
  }
  const b = gi.AABBBounds;
  if (
    !b ||
    typeof b.x1 !== 'number' || !Number.isFinite(b.x1) ||
    typeof b.y1 !== 'number' || !Number.isFinite(b.y1) ||
    typeof b.x2 !== 'number' || !Number.isFinite(b.x2) ||
    typeof b.y2 !== 'number' || !Number.isFinite(b.y2)
  ) {
    return false;
  }
  return Math.abs(b.x2 - b.x1) > 0 || Math.abs(b.y2 - b.y1) > 0;
}

/**
 * Dry-render a VChart spec headlessly with the container's bundled VChart 1.x
 * runtime (when installed) to catch specs that would render a blank canvas in
 * Feishu CardKit without maintaining per-chart-type schema rules.
 */
export function validateVChartSpecWithEngine(spec: Record<string, unknown>): VChartRenderCheckResult {
  const VChartCtor = loadVChartCtor();
  if (!VChartCtor) {
    return { available: false, ok: true };
  }
  const errors: string[] = [];
  let instance: ReturnType<typeof loadVChartCtor> extends (new (...args: any[]) => infer T) | null ? T | null : never = null;
  try {
    const canvas = createHeadlessStubCanvas(600, 400);
    instance = new VChartCtor(spec, {
      mode: 'node',
      modeParams: {
        createCanvas: () => canvas,
        createImageData: () => ({ data: new Uint8ClampedArray(4) }),
      },
      renderCanvas: canvas,
      dpr: 1,
      animation: false,
      interactive: false,
      onError: (...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(' '));
      },
    });
    instance.renderSync();
    const chart = instance.getChart();
    if (!chart) {
      return { available: true, ok: false, renderedPrimitives: 0, issues: ['no_chart_instance', ...errors] };
    }
    let totalRendered = 0;
    let sankeyRenderedLinks = 0;
    let sawSankeyLinkMark = false;
    const ignoredMarks = new Set(['root', 'label', 'totalLabel', 'stackLabel', 'leaderLine']);
    for (const s of chart.getAllSeries?.() ?? []) {
      for (const m of s.getMarks?.() ?? []) {
        const mName = String(m.name ?? '');
        const mType = String(m.type ?? '');
        if (ignoredMarks.has(mName) || mName.startsWith('seriesGroup') || mType === 'text' || mType === 'group') {
          continue;
        }
        const prod = m.getProduct?.();
        const elems = Array.isArray(prod?.elements) ? prod.elements : [];
        const rendered = elems.filter(isVRenderElementRendered).length;
        totalRendered += rendered;
        if (s.type === 'sankey' && mName === 'link') {
          sawSankeyLinkMark = true;
          sankeyRenderedLinks += rendered;
        }
      }
    }
    const issues = [...errors];
    if (totalRendered === 0) {
      issues.push('chart rendered 0 visible data primitives (blank canvas)');
    }
    if (spec.type === 'sankey' && sawSankeyLinkMark && sankeyRenderedLinks === 0) {
      issues.push('sankey rendered 0 visible links');
    }
    return {
      available: true,
      ok: issues.length === 0,
      renderedPrimitives: totalRendered,
      issues,
    };
  } catch (err) {
    return {
      available: true,
      ok: false,
      renderedPrimitives: 0,
      issues: [err instanceof Error ? err.message : String(err), ...errors],
    };
  } finally {
    try {
      instance?.release();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function escapeTableCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function extractChartTitle(spec: Record<string, unknown>): string {
  if (typeof spec.title === 'string' && spec.title.trim()) return spec.title.trim();
  if (isPlainObject(spec.title) && typeof spec.title.text === 'string' && spec.title.text.trim()) {
    return spec.title.text.trim();
  }
  return '';
}

function buildMarkdownTable(headers: string[], rows: string[][], totalCount: number): string {
  const head = `| ${headers.map(escapeTableCell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${r.map(escapeTableCell).join(' | ')} |`).join('\n');
  const suffix = totalCount > rows.length ? `\n\n*（仅展示前 ${rows.length} 条，共 ${totalCount} 条数据）*` : '';
  return `${head}\n${sep}\n${body}${suffix}`;
}

/**
 * Convert a chart spec that failed headless render validation into a compact
 * Markdown table so the user never receives a blank chart canvas or raw JSON.
 */
export function formatChartFallbackMarkdown(spec: Record<string, unknown>): string {
  const title = extractChartTitle(spec);
  const heading = title ? `**${title}**\n\n` : '';

  if (spec.type === 'sankey') {
    const extracted = extractSankeyNodesAndLinks(spec.data);
    if (extracted && extracted.links.length > 0) {
      const srcField = typeof spec.sourceField === 'string' && spec.sourceField.trim() ? spec.sourceField.trim() : 'source';
      const tgtField = typeof spec.targetField === 'string' && spec.targetField.trim() ? spec.targetField.trim() : 'target';
      const valField = typeof spec.valueField === 'string' && spec.valueField.trim() ? spec.valueField.trim() : 'value';
      const sorted = [...extracted.links].sort((a, b) => Number(b[valField] ?? 0) - Number(a[valField] ?? 0));
      const rows = sorted.slice(0, MAX_FALLBACK_TABLE_ROWS).map((link) => [
        String(link[srcField] ?? ''),
        String(link[tgtField] ?? ''),
        String(link[valField] ?? ''),
      ]);
      return `${heading}${buildMarkdownTable(['来源', '去向', '数值'], rows, sorted.length)}`;
    }
  }

  const datasets = Array.isArray(spec.data) ? spec.data : isPlainObject(spec.data) ? [spec.data] : [];
  for (const ds of datasets) {
    if (!isPlainObject(ds) || !Array.isArray(ds.values)) continue;
    const objs = ds.values.filter(isPlainObject);
    if (objs.length === 0) continue;
    const cols: string[] = [];
    for (const row of objs.slice(0, MAX_FALLBACK_TABLE_ROWS)) {
      for (const key of Object.keys(row)) {
        if (!cols.includes(key) && cols.length < MAX_FALLBACK_TABLE_COLS) {
          const val = row[key];
          if (val === null || val === undefined || typeof val !== 'object') {
            cols.push(key);
          }
        }
      }
    }
    if (cols.length > 0) {
      const rows = objs.slice(0, MAX_FALLBACK_TABLE_ROWS).map((row) => cols.map((col) => String(row[col] ?? '')));
      return `${heading}${buildMarkdownTable(cols, rows, objs.length)}`;
    }
  }

  return title ? `**${title}**（暂无可展示图表数据）` : '（图表数据为空，已省略空白画布）';
}

type ParseVChartOutcome =
  | { kind: 'chart'; element: FeishuChartElement }
  | { kind: 'fallback'; markdown: string }
  | null;

function parseVChartFenceBody(
  rawBody: string,
  chartIndex: number,
  validateSpec?: VChartSpecValidator | null,
): ParseVChartOutcome {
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

  if (validateSpec !== null) {
    const check = (validateSpec ?? validateVChartSpecWithEngine)(normalizedSpec);
    if (check.available && !check.ok) {
      return {
        kind: 'fallback',
        markdown: formatChartFallbackMarkdown(normalizedSpec),
      };
    }
  }

  return {
    kind: 'chart',
    element: {
      tag: 'chart',
      element_id: `vchart_${chartIndex}`,
      aspect_ratio: aspectRatio,
      color_theme: colorTheme,
      preview,
      height,
      chart_spec: normalizedSpec,
    },
  };
}

interface ParsedSegment {
  kind: 'markdown' | 'chart';
  text?: string;
  element?: FeishuChartElement;
}

function parseMarkdownWithVCharts(
  text: string,
  validateSpec?: VChartSpecValidator | null,
): { segments: ParsedSegment[]; chartCount: number; fallbackCount: number } {
  const lines = text.split('\n');
  const segments: ParsedSegment[] = [];
  let mdLines: string[] = [];
  let chartCount = 0;
  let fallbackCount = 0;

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
        const outcome = parseVChartFenceBody(body, chartCount, validateSpec);
        if (outcome?.kind === 'chart') {
          if (mdLines.length > 0) {
            segments.push({ kind: 'markdown', text: mdLines.join('\n') });
            mdLines = [];
          }
          segments.push({ kind: 'chart', element: outcome.element });
          chartCount += 1;
          i = closeIdx + 1;
          continue;
        }
        if (outcome?.kind === 'fallback') {
          mdLines.push('', outcome.markdown, '');
          fallbackCount += 1;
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

  return { segments, chartCount, fallbackCount };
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
    validateSpec?: VChartSpecValidator | null;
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

  const { segments, chartCount, fallbackCount } = parseMarkdownWithVCharts(text, options.validateSpec);
  if (chartCount === 0 && fallbackCount === 0) {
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
  const { segments, chartCount } = parseMarkdownWithVCharts(text, null);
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
