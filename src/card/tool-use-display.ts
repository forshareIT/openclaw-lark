import type { ToolUseTraceStep } from './tool-use-trace-store.js';
export type ToolUseStepStatus = ToolUseTraceStep['status'];
export interface ToolUseDisplayBlock {
  language: 'json' | 'text';
  content: string;
}
export interface ToolUseDisplayStep {
  title: string;
  detail?: string;
  iconToken: string;
  status: ToolUseStepStatus;
  resultBlock?: ToolUseDisplayBlock;
  errorBlock?: ToolUseDisplayBlock;
}
export interface ToolUseDisplayResult {
  content: string;
  stepCount: number;
  displayedStepCount: number;
  omittedStepCount: number;
  steps: ToolUseDisplayStep[];
}

/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Structured tool-use display for Lark/Feishu cards.
 */
import * as reasoning_utils_1 from './reasoning-utils.js';
const EMPTY_TOOL_USE_PLACEHOLDER = 'No tool steps available';
const MAX_VISIBLE_TOOL_USE_STEPS = 20;
const DEFAULT_SUMMARY_PREFERENCE: any = ['matched', 'code', 'quoted', 'url', 'line'];
const TOOL_DESCRIPTORS: any = [
  {
    aliases: ['skill'],
    iconToken: 'app-default_outlined',
    title: 'Load skill',
    sanitizer: 'skill',
    paramKeys: ['skill', 'name'],
    summaryPatterns: [/^(?:load|use)\s+skill\s+(.+)$/i],
  },
  {
    aliases: ['read', 'open'],
    iconToken: 'file-link-text_outlined',
    title: 'Read',
    sanitizer: 'path',
    paramKeys: ['file_path', 'path', 'file'],
    summaryPatterns: [/^(?:read|open)\s+(?:file\s+)?(.+)$/i],
    summaryPreference: ['code', 'quoted', 'matched', 'line'],
  },
  {
    aliases: ['write', 'edit'],
    iconToken: 'edit_outlined',
    title: 'Edit',
    sanitizer: 'path',
    paramKeys: ['file_path', 'path', 'file'],
    summaryPatterns: [/^(?:edit|write)\s+(?:file\s+)?(.+)$/i],
    summaryPreference: ['code', 'quoted', 'matched', 'line'],
  },
  {
    aliases: ['web_search', 'web-search', 'search'],
    iconToken: 'search_outlined',
    title: 'Search web',
    sanitizer: 'search',
    paramKeys: ['query', 'q'],
    summaryPatterns: [/^(?:search\s+(?:web\s+)?(?:for|about)|query)\s+(.+)$/i],
    summaryPreference: ['quoted', 'matched', 'line'],
  },
  {
    aliases: ['web_fetch', 'web-fetch', 'fetch'],
    iconToken: 'language_outlined',
    title: 'Fetch web page',
    sanitizer: 'url',
    paramKeys: ['url'],
    summaryPatterns: [/^(?:fetch|open)\s+(?:web\s+page\s+)?(?:from\s+)?(.+)$/i],
    summaryPreference: ['url', 'matched', 'quoted', 'line'],
  },
  {
    aliases: ['grep'],
    iconToken: 'doc-search_outlined',
    title: 'Search text',
    sanitizer: 'generic',
    detailFromParams: (params: any) => buildPatternDetail(params, { includeTarget: true }),
    summaryPatterns: [/^(?:search\s+text(?:\s+by\s+pattern)?|grep)\s+(.+)$/i],
  },
  {
    aliases: ['glob'],
    iconToken: 'folder_outlined',
    title: 'Search files',
    sanitizer: 'generic',
    paramKeys: ['pattern'],
    summaryPatterns: [/^(?:search\s+files(?:\s+by\s+pattern)?|glob)\s+(.+)$/i],
  },
  {
    aliases: ['exec', 'bash', 'command', 'run'],
    iconToken: 'setting_outlined',
    title: 'Run command',
    sanitizer: 'command',
    paramKeys: ['description', 'command', 'script'],
    summaryPatterns: [/^(?:run|execute)\s+(?:command|script)?\s*(.+)$/i],
    summaryPreference: ['code', 'quoted', 'matched', 'line'],
  },
  {
    aliases: ['browser', 'playwright', 'navigate'],
    iconToken: 'browser-mac_outlined',
    title: 'Browser',
    sanitizer: 'url',
    paramKeys: ['url'],
    summaryPatterns: [/^(?:open|browse|visit|navigate\s+to)\s+(.+)$/i],
    summaryPreference: ['url', 'quoted', 'matched', 'line'],
  },
  {
    aliases: ['agent', 'task', 'spawn'],
    iconToken: 'robot_outlined',
    title: 'Run sub-agent',
    sanitizer: 'generic',
    paramKeys: ['task', 'description', 'prompt'],
    summaryPatterns: [/^(?:run\s+sub-?agent|spawn\s+agent)\s+(.+)$/i],
  },
  {
    aliases: ['check', 'determine', 'verify'],
    iconToken: 'list-check_outlined',
    title: 'Check',
    sanitizer: 'generic',
    paramKeys: ['target', 'subject', 'description'],
  },
  {
    aliases: ['summarize', 'analyze', 'prepare'],
    iconToken: 'report_outlined',
    title: 'Analyze',
    sanitizer: 'generic',
    paramKeys: ['target', 'subject', 'description'],
  },
];
function normalizeToolUseDisplay(params: any) {
  const traceSteps = params.traceSteps ?? [];
  const showFullPaths = params.showFullPaths === true;
  const showResultDetails = params.showResultDetails === true;
  const sources = traceSteps.map(toTraceSource);
  const allSteps = sources
    .map((source: any) => formatToolStep(source, { showFullPaths, showResultDetails }))
    .filter((step: any) => !!step);
  const stepCount = allSteps.length;
  const steps = allSteps.slice(-MAX_VISIBLE_TOOL_USE_STEPS);
  const displayedStepCount = steps.length;
  const omittedStepCount = Math.max(0, stepCount - displayedStepCount);
  return {
    content: steps.map((step: any) => (step.detail ? `- ${step.title}: ${step.detail}` : `- ${step.title}`)).join('\n'),
    stepCount,
    displayedStepCount,
    omittedStepCount,
    steps,
  };
}
function buildToolUseTitleSuffix(params: any) {
  const { stepCount, displayedStepCount = stepCount, omittedStepCount = 0 } = params;
  if (omittedStepCount > 0) {
    return {
      zh: `最近 ${displayedStepCount} / 共 ${stepCount} 个步骤（省略 ${omittedStepCount} 个）`,
      en: `Latest ${displayedStepCount} of ${stepCount} steps (${omittedStepCount} earlier hidden)`,
    };
  }
  return {
    zh: `查看 ${stepCount} 个步骤`,
    en: `Show ${stepCount} step${stepCount === 1 ? '' : 's'}`,
  };
}
function toTraceSource(step: any) {
  return {
    toolName: step.toolName,
    params: step.params,
    result: step.result,
    error: step.error,
    durationMs: step.durationMs,
    status: step.status,
  };
}
function formatToolStep(source: any, options: any) {
  const descriptor = resolveToolDescriptor(source.toolName);
  const rawDetail =
    (descriptor ? extractDetailFromParams(source.params, descriptor) : undefined) ??
    (descriptor ? extractDetailFromSummary(source.summaryText, descriptor) : cleanupLine(source.summaryText ?? '')) ??
    undefined;
  const detail = rawDetail ? sanitizeToolDetail(descriptor?.sanitizer ?? 'generic', rawDetail, options) : undefined;
  const title = buildToolTitle(source, descriptor, rawDetail);
  const status = resolveStepStatus(source);
  const errorBlock = source.error ? buildErrorBlock(source.error, descriptor) : undefined;
  const resultBlock = !errorBlock && options.showResultDetails ? buildResultBlock(source, descriptor) : undefined;
  return {
    title,
    detail,
    iconToken: descriptor?.iconToken ?? 'setting-inter_outlined',
    status,
    resultBlock,
    errorBlock,
  };
}
function buildToolTitle(source: any, descriptor: any, rawDetail: any) {
  const baseTitle =
    descriptor?.title === 'Read' && rawDetail && isSkillPathValue(rawDetail)
      ? 'Skill Read'
      : (descriptor?.title ?? humanizeToolName(source.toolName ?? 'tool'));
  const durationLabel = source.durationMs != null ? formatDurationLabel(source.durationMs) : undefined;
  return durationLabel ? `${baseTitle} (${durationLabel})` : baseTitle;
}
function resolveToolDescriptor(toolName: any) {
  const normalizedName = (0, reasoning_utils_1.normalizeToolName)(toolName);
  return TOOL_DESCRIPTORS.find((descriptor: any) =>
    descriptor.aliases.some(
      (alias: any) =>
        normalizedName === alias || normalizedName.startsWith(`${alias}_`) || normalizedName.startsWith(`${alias}-`),
    ),
  );
}
function extractDetailFromParams(params: any, descriptor: any) {
  if (!params) return undefined;
  if (descriptor.detailFromParams) return descriptor.detailFromParams(params);
  for (const key of descriptor.paramKeys ?? []) {
    const value = params[key];
    const text = extractScalarText(value);
    if (text) return text;
  }
  return undefined;
}
function extractDetailFromSummary(summaryText: any, descriptor: any) {
  if (!summaryText) return undefined;
  const lines = summaryText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line: any) => cleanupLine(stripMarkdown(line)))
    .filter((line: any) => line && !isNoiseLine(line));
  for (const line of lines) {
    const signals = buildSummarySignals(line, descriptor.summaryPatterns ?? []);
    const detail = pickSummaryDetail(signals, descriptor.summaryPreference ?? DEFAULT_SUMMARY_PREFERENCE);
    if (detail) return detail;
  }
  return undefined;
}
function buildSummarySignals(line: any, patterns: any) {
  const matched = patterns.map((pattern: any) => line.match(pattern)?.[1]?.trim()).find((value: any) => Boolean(value));
  return {
    line,
    matched,
    code: extractFirstCodeSpan(line),
    quoted: extractFirstQuotedText(line),
    url: extractFirstUrl(line),
  };
}
function pickSummaryDetail(signals: any, preference: any) {
  for (const key of preference) {
    const value = signals[key];
    if (value) return value;
  }
  return undefined;
}
function buildResultBlock(source: any, descriptor: any) {
  if (source.result == null) return undefined;
  if (descriptor && ['Read', 'Edit', 'Fetch web page', 'Browser'].includes(descriptor.title)) {
    return undefined;
  }
  return buildDisplayBlock(sanitizeDisplayBlockValue(source.result, descriptor));
}
function buildErrorBlock(error: any, descriptor: any) {
  return buildDisplayBlock(sanitizeDisplayBlockValue(error, descriptor), 'text');
}
function sanitizeDisplayBlockValue(value: any, descriptor: any) {
  if (descriptor?.sanitizer === 'command' && typeof value === 'string') {
    return (0, reasoning_utils_1.redactInlineSecrets)(value);
  }
  return value;
}
function buildPatternDetail(params: any, options: any) {
  const pattern = extractScalarText(params.pattern);
  const target = extractScalarText(params.glob ?? params.path ?? params.file_path);
  if (pattern && target && options.includeTarget) {
    return `${pattern} in ${target}`;
  }
  return pattern ?? target ?? undefined;
}
function extractScalarText(value: any) {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}
function sanitizeToolDetail(kind: any, value: any, options: any) {
  if (kind === 'command') {
    const cleaned = normalizeInlineDisplayText(value);
    if (!cleaned) return undefined;
    return sanitizeCommandLike(cleaned, options);
  }
  const cleaned = sanitizeGenericText(value);
  if (!cleaned) return undefined;
  switch (kind) {
    case 'skill':
      return (
        cleaned
          .replace(/^skill\s+/i, '')
          .replace(/[-_]+/g, ' ')
          .trim() || 'skill'
      );
    case 'path':
      return sanitizePathLike(cleaned, options);
    case 'search':
      return stripQuotes(cleaned);
    case 'url':
      return stripQuotes(cleaned).replace(/^from\s+/i, '');
    case 'generic':
    default:
      return cleaned;
  }
}
function normalizeInlineDisplayText(value: any) {
  return value.replace(/\s+/g, ' ').trim();
}
function sanitizePathLike(value: any, options: any) {
  const cleaned = sanitizeGenericText(value)
    .replace(/^(?:from|file|path)\s+/i, '')
    .trim();
  if (options.showFullPaths) return cleaned;
  const skillMatch = cleaned.match(/(?:^|\/)skills\/([^/]+)\//i);
  if (skillMatch?.[1]) {
    return skillMatch[1].replace(/[-_]+/g, ' ').trim() || cleaned;
  }
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? cleaned;
}
function sanitizeCommandLike(value: any, options: any) {
  const cleaned = stripQuotes(value)
    .replace(/^(?:command|script|description)\s+/i, '')
    .replace(/^.*?\s+->\s+/i, '')
    .trim();
  if (!cleaned) return 'command';
  const redacted = (0, reasoning_utils_1.redactInlineSecrets)(cleaned);
  return options.showFullPaths ? redacted : redactCommandPaths(redacted);
}
function resolveStepStatus(source: any) {
  if (source.error) return 'error';
  if (source.status) return source.status;
  return 'success';
}
function buildDisplayBlock(value: any, fallbackLanguage: any = 'json') {
  if (value == null) return undefined;
  if (typeof value === 'string') {
    const normalized = value.replace(/\r\n/g, '\n').trim();
    if (!normalized) return undefined;
    const parsed = tryParseJson(normalized);
    if (parsed && typeof parsed === 'object') {
      const prettyJson = stringifyJson(parsed);
      if (prettyJson) {
        return { language: 'json', content: prettyJson };
      }
    }
    return { language: fallbackLanguage === 'json' ? 'text' : fallbackLanguage, content: normalized };
  }
  if (typeof value === 'object') {
    const prettyJson = stringifyJson(value);
    if (prettyJson) {
      return { language: 'json', content: prettyJson };
    }
  }
  const normalized = String(value).trim();
  return normalized ? { language: 'text', content: normalized } : undefined;
}
function stringifyJson(value: any) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return undefined;
  }
}
function tryParseJson(value: any) {
  const trimmed = value.trim();
  if (!trimmed || !/^(?:\{|\[)/.test(trimmed)) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}
function redactCommandPaths(command: any) {
  return command
    .split(/(\s+)/)
    .map((segment: any) => {
      if (!segment || /^\s+$/.test(segment)) return segment;
      return redactCommandToken(segment);
    })
    .join('');
}
function redactCommandToken(token: any) {
  const match = token.match(/^([("'`]*)(.*?)([)"'`,;:]*)$/);
  if (!match) return token;
  const [, prefix, rawCore, suffix] = match;
  const core = redactPathAssignment(rawCore);
  return `${prefix}${core}${suffix}`;
}
function redactPathAssignment(value: any) {
  const equalsIndex = value.indexOf('=');
  if (equalsIndex > 0) {
    const left = value.slice(0, equalsIndex + 1);
    const right = value.slice(equalsIndex + 1);
    return `${left}${redactStandalonePath(right)}`;
  }
  return redactStandalonePath(value);
}
function redactStandalonePath(value: any) {
  if (/^https?:\/\//i.test(value)) return sanitizeUrlForDisplay(value);
  if (!looksLikePathToken(value)) return value;
  return basenameFromPath(value);
}
function sanitizeUrlForDisplay(url: any) {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (/(secret|token|password|key|credential|bearer|auth)/i.test(key)) {
        parsed.searchParams.set(key, '[redacted]');
      }
    }
    return parsed.toString();
  } catch {
    return url;
  }
}
function looksLikePathToken(value: any) {
  return (
    value.startsWith('~/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('/') ||
    value.includes('/')
  );
}
function basenameFromPath(value: any) {
  const cleaned = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const segments = cleaned.split('/').filter(Boolean);
  return segments.at(-1) ?? value;
}
function isSkillPathValue(value: any) {
  return /(?:^|\/)skills\/[^/]+\//i.test(value);
}
function sanitizeGenericText(value: any) {
  return value
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function cleanupLine(line: any) {
  return line
    .replace(/^[-*•]\s*/, '')
    .replace(/^\d+[.)]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function stripMarkdown(line: any) {
  return line
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^>\s*/, '')
    .trim();
}
function isNoiseLine(line: any) {
  return /^(?:completed|complete|done|success|succeeded|running|started|finished|ok)$/i.test(line);
}
function humanizeToolName(name: any) {
  const cleaned = name.replace(/[-_]+/g, ' ').trim();
  if (!cleaned) return 'Tool';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
function formatDurationLabel(durationMs: any) {
  return durationMs < 1000 ? `${durationMs} ms` : `${(durationMs / 1000).toFixed(1)} s`;
}
function stripQuotes(value: any) {
  return value.replace(/^[`'"]+|[`'"]+$/g, '').trim();
}
function extractFirstCodeSpan(value: any) {
  const match = value.match(/`([^`]+)`/);
  return match?.[1]?.trim() || undefined;
}
function extractFirstQuotedText(value: any) {
  const match = value.match(/["']([^"']+)["']/);
  return match?.[1]?.trim() || undefined;
}
function extractFirstUrl(value: any) {
  const match = value.match(/\bhttps?:\/\/[^\s"'`]+/i);
  return match?.[0]?.trim() || undefined;
}

export { normalizeToolUseDisplay, buildToolUseTitleSuffix, EMPTY_TOOL_USE_PLACEHOLDER, MAX_VISIBLE_TOOL_USE_STEPS };
