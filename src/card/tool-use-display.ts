// @ts-nocheck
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

import * as reasoning_utils_1 from './reasoning-utils.js';
/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Structured tool-use display for Lark/Feishu cards.
 */
const EMPTY_TOOL_USE_PLACEHOLDER = 'No tool steps available';
const MAX_VISIBLE_TOOL_USE_STEPS = 20;
const DEFAULT_SUMMARY_PREFERENCE = ['matched', 'code', 'quoted', 'url', 'line'];
const TOOL_DESCRIPTORS = [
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
        detailFromParams: (params) => buildPatternDetail(params, { includeTarget: true }),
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
        paramKeys: ['command', 'cmd', 'script', 'description'],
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
/** Classify errors without copying tool output or identifiers into the card. */
function summarizeNativeToolError(data) {
    const status = typeof data?.status === 'string' ? data.status.toLowerCase() : '';
    const text = [data?.error, data?.result?.error, data?.result?.error?.message, data?.result?.message]
        .filter(x => typeof x === 'string').map(x => x.slice(0, 4096)).join('\n');
    if (/No session found/i.test(text)) return '未找到目标会话（可能已重置或归档）';
    if (/rate.?limit|too many requests/i.test(text)) return '上游请求限流';
    if (/unknown (?:option|argument|flag)|unrecognized arguments|unexpected argument|invalid argument/i.test(text)) return '命令参数不兼容';
    if (/permission denied|forbidden|access denied/i.test(text)) return '访问权限不足';
    if (/unauthorized|authentication failed|not authenticated/i.test(text)) return '认证未通过';
    if (/timed? ?out|timeout/.test(status) || /timed? ?out|timeout/i.test(text)) return '工具请求超时';
    if (['cancelled','canceled','aborted'].includes(status)) return '工具执行已取消';
    if (['declined','blocked'].includes(status)) return '工具执行被拒绝';
    const code = data?.exitCode ?? data?.result?.exitCode;
    if (Number.isSafeInteger(code) && code !== 0) return `命令执行失败（退出码 ${code}）`;
    return '工具执行失败';
}


function normalizeToolUseDisplay(params) {
    const traceSteps = params.traceSteps ?? [];
    const showFullPaths = params.showFullPaths === true;
    const showResultDetails = params.showResultDetails === true;
    const sources = traceSteps.map(toTraceSource);
    const allSteps = sources
        .map((source) => formatToolStep(source, { showFullPaths, showResultDetails }))
        .filter((step) => !!step);
    const stepCount = allSteps.length;
    const steps = allSteps.slice(-MAX_VISIBLE_TOOL_USE_STEPS);
    const displayedStepCount = steps.length;
    const omittedStepCount = Math.max(0, stepCount - displayedStepCount);
    return {
        content: steps.map((step) => (step.detail ? `- ${step.title}: ${step.detail}` : `- ${step.title}`)).join('\n'),
        stepCount,
        displayedStepCount,
        omittedStepCount,
        steps,
    };
}
function buildToolUseTitleSuffix(params) {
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
function toTraceSource(step) {
    return {
        toolName: step.toolName,
        params: step.params,
        result: step.result,
        error: step.error,
        durationMs: step.durationMs,
        status: step.status,
    };
}
function formatToolStep(source, options) {
    const descriptor = resolveToolDescriptor(source.toolName) ??
        (['command', 'cmd', 'script'].some(key => typeof source.params?.[key] === 'string')
            ? TOOL_DESCRIPTORS.find(item => item.sanitizer === 'command') : undefined);
    const rawDetail = (descriptor ? extractDetailFromParams(source.params, descriptor) : undefined) ??
        (descriptor ? extractDetailFromSummary(source.summaryText, descriptor) : cleanupLine(source.summaryText ?? '')) ??
        undefined;
    let detail = rawDetail ? sanitizeToolDetail(descriptor?.sanitizer ?? 'generic', rawDetail, options) : undefined;
    const skillCwd = relativeSkillPath(source.params?.cwd ?? source.params?.workdir);
    if (descriptor?.sanitizer === 'command' && detail && skillCwd)
        detail += `\n工作目录：${skillCwd}`;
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
function buildToolTitle(source, descriptor, rawDetail) {
    const baseTitle = descriptor?.title === 'Read' && rawDetail && isSkillPathValue(rawDetail)
        ? 'Skill Read'
        : (descriptor?.title ?? humanizeToolName(source.toolName ?? 'tool'));
    const durationLabel = source.durationMs != null ? formatDurationLabel(source.durationMs) : undefined;
    return durationLabel ? `${baseTitle} (${durationLabel})` : baseTitle;
}
function resolveToolDescriptor(toolName) {
    const normalizedName = (0, reasoning_utils_1.normalizeToolName)(toolName);
    return TOOL_DESCRIPTORS.find((descriptor) => descriptor.aliases.some((alias) => normalizedName === alias || normalizedName.startsWith(`${alias}_`) || normalizedName.startsWith(`${alias}-`)));
}
function extractDetailFromParams(params, descriptor) {
    if (!params)
        return undefined;
    if (descriptor.detailFromParams)
        return descriptor.detailFromParams(params);
    for (const key of descriptor.paramKeys ?? []) {
        const value = params[key];
        const text = extractScalarText(value);
        if (text)
            return text;
    }
    return undefined;
}
function extractDetailFromSummary(summaryText, descriptor) {
    if (!summaryText)
        return undefined;
    const lines = summaryText
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => cleanupLine(stripMarkdown(line)))
        .filter((line) => line && !isNoiseLine(line));
    for (const line of lines) {
        const signals = buildSummarySignals(line, descriptor.summaryPatterns ?? []);
        const detail = pickSummaryDetail(signals, descriptor.summaryPreference ?? DEFAULT_SUMMARY_PREFERENCE);
        if (detail)
            return detail;
    }
    return undefined;
}
function buildSummarySignals(line, patterns) {
    const matched = patterns
        .map((pattern) => line.match(pattern)?.[1]?.trim())
        .find((value) => Boolean(value));
    return {
        line,
        matched,
        code: extractFirstCodeSpan(line),
        quoted: extractFirstQuotedText(line),
        url: extractFirstUrl(line),
    };
}
function pickSummaryDetail(signals, preference) {
    for (const key of preference) {
        const value = signals[key];
        if (value)
            return value;
    }
    return undefined;
}
function buildResultBlock(source, descriptor) {
    if (source.result == null)
        return undefined;
    if (descriptor && ['Read', 'Edit', 'Fetch web page', 'Browser'].includes(descriptor.title)) {
        return undefined;
    }
    return buildDisplayBlock(sanitizeDisplayBlockValue(source.result, descriptor));
}
function buildErrorBlock(error, descriptor) {
    return buildDisplayBlock(sanitizeDisplayBlockValue(error, descriptor), 'text');
}
function sanitizeDisplayBlockValue(value, descriptor) {
    if (descriptor?.sanitizer === 'command' && typeof value === 'string') {
        return (0, reasoning_utils_1.redactInlineSecrets)(value);
    }
    return value;
}
function buildPatternDetail(params, options) {
    const pattern = extractScalarText(params.pattern);
    const target = extractScalarText(params.glob ?? params.path ?? params.file_path);
    if (pattern && target && options.includeTarget) {
        return `${pattern} in ${target}`;
    }
    return pattern ?? target ?? undefined;
}
function extractScalarText(value) {
    if (typeof value === 'string')
        return value.trim() || undefined;
    if (typeof value === 'number' || typeof value === 'boolean')
        return String(value);
    return undefined;
}
function sanitizeToolDetail(kind, value, options) {
    if (kind === 'command') {
        const cleaned = normalizeInlineDisplayText(value);
        if (!cleaned)
            return undefined;
        return sanitizeCommandLike(cleaned, options);
    }
    const cleaned = sanitizeGenericText(value);
    if (!cleaned)
        return undefined;
    switch (kind) {
        case 'skill':
            return (cleaned
                .replace(/^skill\s+/i, '')
                .replace(/[-_]+/g, ' ')
                .trim() || 'skill');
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
function normalizeInlineDisplayText(value) {
    return value.replace(/\s+/g, ' ').trim();
}
function sanitizePathLike(value, options) {
    const cleaned = sanitizeGenericText(value)
        .replace(/^(?:from|file|path)\s+/i, '')
        .trim();
    if (options.showFullPaths)
        return cleaned;
    return relativeSkillPath(cleaned) ?? basenameFromPath(cleaned);
}
function sanitizeCommandLike(value, options) {
    const cleaned = value.trim();
    if (!cleaned)
        return 'command';
    const redacted = (0, reasoning_utils_1.redactInlineSecrets)(cleaned);
    return options.showFullPaths ? redacted : redactCommandPaths(redacted);
}
function resolveStepStatus(source) {
    if (source.error)
        return 'error';
    if (source.status)
        return source.status;
    return 'success';
}
function buildDisplayBlock(value, fallbackLanguage = 'json') {
    if (value == null)
        return undefined;
    if (typeof value === 'string') {
        const normalized = value.replace(/\r\n/g, '\n').trim();
        if (!normalized)
            return undefined;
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
function stringifyJson(value) {
    try {
        return JSON.stringify(value, null, 2);
    }
    catch {
        return undefined;
    }
}
function tryParseJson(value) {
    const trimmed = value.trim();
    if (!trimmed || !/^(?:\{|\[)/.test(trimmed)) {
        return undefined;
    }
    try {
        return JSON.parse(trimmed);
    }
    catch {
        return undefined;
    }
}
function redactCommandPaths(command) {
    return command
        .split(/(\s+)/)
        .map((segment) => {
        if (!segment || /^\s+$/.test(segment))
            return segment;
        return redactCommandToken(segment);
    })
        .join('');
}
function redactCommandToken(token) {
    const match = token.match(/^([("'`]*)(.*?)([)"'`,;:]*)$/);
    if (!match)
        return token;
    const [, prefix, rawCore, suffix] = match;
    const core = redactPathAssignment(rawCore);
    return `${prefix}${core}${suffix}`;
}
function redactPathAssignment(value) {
    const equalsIndex = value.indexOf('=');
    if (equalsIndex > 0) {
        const left = value.slice(0, equalsIndex + 1);
        const right = value.slice(equalsIndex + 1);
        return `${left}${redactStandalonePath(right)}`;
    }
    return redactStandalonePath(value);
}
function redactStandalonePath(value) {
    if (/^https?:\/\//i.test(value))
        return sanitizeUrlForDisplay(value);
    if (!looksLikePathToken(value))
        return value;
    return basenameFromPath(value);
}
function sanitizeUrlForDisplay(url) {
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
    }
    catch {
        return url;
    }
}
function looksLikePathToken(value) {
    return (value.startsWith('~/') ||
        value.startsWith('./') ||
        value.startsWith('../') ||
        value.startsWith('/') ||
        value.includes('/'));
}
// Retain the resource identity beneath skills/, independent of the shell command.
// Absolute host prefixes are still hidden by the existing path-display policy.
function relativeSkillPath(value) {
    if (typeof value !== 'string') return undefined;
    const segments = value.replace(/\\/g, '/').split('/').filter(Boolean);
    const index = segments.findLastIndex(segment => segment.toLowerCase() === 'skills');
    if (index < 0 || !segments[index + 1] || segments.slice(index + 1).some(segment => segment === '..' || segment === '.'))
        return undefined;
    return segments.slice(index).join('/');
}
function basenameFromPath(value) {
    const cleaned = value.replace(/\\/g, '/').replace(/\/+$/, '');
    const segments = cleaned.split('/').filter(Boolean);
    return relativeSkillPath(cleaned) ?? segments.at(-1) ?? value;
}
function isSkillPathValue(value) {
    return /(?:^|\/)skills\/[^/]+\//i.test(value);
}
function sanitizeGenericText(value) {
    return value
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}
function cleanupLine(line) {
    return line
        .replace(/^[-*•]\s*/, '')
        .replace(/^\d+[.)]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
}
function stripMarkdown(line) {
    return line
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/^>\s*/, '')
        .trim();
}
function isNoiseLine(line) {
    return /^(?:completed|complete|done|success|succeeded|running|started|finished|ok)$/i.test(line);
}
function humanizeToolName(name) {
    const cleaned = name.replace(/[-_]+/g, ' ').trim();
    if (!cleaned)
        return 'Tool';
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
function formatDurationLabel(durationMs) {
    return durationMs < 1000 ? `${durationMs} ms` : `${(durationMs / 1000).toFixed(1)} s`;
}
function stripQuotes(value) {
    return value.replace(/^[`'"]+|[`'"]+$/g, '').trim();
}
function extractFirstCodeSpan(value) {
    const match = value.match(/`([^`]+)`/);
    return match?.[1]?.trim() || undefined;
}
function extractFirstQuotedText(value) {
    const match = value.match(/["']([^"']+)["']/);
    return match?.[1]?.trim() || undefined;
}
function extractFirstUrl(value) {
    const match = value.match(/\bhttps?:\/\/[^\s"'`]+/i);
    return match?.[0]?.trim() || undefined;
}

export {
  normalizeToolUseDisplay,
  buildToolUseTitleSuffix,
  summarizeNativeToolError,
  EMPTY_TOOL_USE_PLACEHOLDER,
  MAX_VISIBLE_TOOL_USE_STEPS,
};
