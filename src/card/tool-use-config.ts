/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Resolution logic for Feishu tool-use display.
 *
 * The source of truth is OpenClaw's effective verbose state:
 * inline `/verbose` override > session store override > config default.
 * Feishu channel config only retains UI-level detail (`showFullPaths`).
 */

import type { ClawdbotConfig } from '../core/sdk-compat';
import { readSessionEntryAsync, readSessionEntrySync } from '../core/sdk-compat';
import type { FeishuConfig } from '../core/types';

export type ToolUseMode = 'off' | 'on' | 'full';

export interface ToolUseDisplayConfig {
  mode: ToolUseMode;
  showToolUse: boolean;
  showToolResultDetails: boolean;
  showFullPaths: boolean;
}

export async function resolveToolUseDisplayConfigAsync(params: {
  cfg: ClawdbotConfig;
  feishuCfg: FeishuConfig | undefined;
  agentId: string;
  sessionKey: string;
  body?: string;
}): Promise<ToolUseDisplayConfig> {
  const inline = extractInlineVerboseMode(params.body);
  let sessionMode: ToolUseMode | undefined;
  if (!inline) {
    try {
      const entry = await readSessionEntryAsync({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
      });
      sessionMode = normalizeToolUseMode((entry as { verboseLevel?: unknown } | undefined)?.verboseLevel);
    } catch {
      sessionMode = undefined;
    }
  }
  const mode = inline ?? sessionMode ?? normalizeToolUseMode(params.cfg.agents?.defaults?.verboseDefault) ?? 'off';
  return {
    mode,
    showToolUse: mode !== 'off',
    showToolResultDetails: mode === 'full',
    showFullPaths: params.feishuCfg?.toolUseDisplay?.showFullPaths === true,
  };
}

export function resolveToolUseDisplayConfig(params: {
  cfg: ClawdbotConfig;
  feishuCfg: FeishuConfig | undefined;
  agentId: string;
  sessionKey: string;
  body?: string;
}): ToolUseDisplayConfig {
  const mode = resolveEffectiveVerboseMode(params);
  return {
    mode,
    showToolUse: mode !== 'off',
    showToolResultDetails: mode === 'full',
    showFullPaths: params.feishuCfg?.toolUseDisplay?.showFullPaths === true,
  };
}

function resolveEffectiveVerboseMode(params: {
  cfg: ClawdbotConfig;
  agentId: string;
  sessionKey: string;
  body?: string;
}): ToolUseMode {
  return (
    extractInlineVerboseMode(params.body) ??
    resolveSessionVerboseMode(params.cfg, params.sessionKey, params.agentId) ??
    normalizeToolUseMode(params.cfg.agents?.defaults?.verboseDefault) ??
    'off'
  );
}

function resolveSessionVerboseMode(cfg: ClawdbotConfig, sessionKey: string, agentId: string): ToolUseMode | undefined {
  try {
    const entry = readSessionEntrySync({ cfg, agentId, sessionKey });
    return normalizeToolUseMode((entry as { verboseLevel?: unknown } | undefined)?.verboseLevel);
  } catch {
    return undefined;
  }
}

function extractInlineVerboseMode(body?: string): ToolUseMode | undefined {
  if (!body) return undefined;
  const matches = body.matchAll(/(?:^|\s)\/(?:verbose|v)(?::|\s+)(on|off|full)\b/gi);
  let last: ToolUseMode | undefined;
  for (const match of matches) {
    last = normalizeToolUseMode(match[1]);
  }
  return last;
}

function normalizeToolUseMode(value: unknown): ToolUseMode | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'on' || normalized === 'full') {
    return normalized;
  }
  return undefined;
}
