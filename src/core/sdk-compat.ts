/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Centralized OpenClaw Plugin SDK compatibility layer (>=2026.11.0).
 *
 * Keeping all volatile `openclaw/plugin-sdk/*` subpaths and shims in one
 * module ensures future OpenClaw upgrades only require updating this boundary
 * instead of touching 100+ files across the plugin.
 */

import { jsonResult, resolveDefaultAgentId } from 'openclaw/plugin-sdk/agent-runtime';
import {
  createReplyPrefixContext,
  createTypingCallbacks,
} from 'openclaw/plugin-sdk/channel-outbound';
import { resolveDmGroupAccessWithLists } from 'openclaw/plugin-sdk/channel-policy';
import { emptyPluginConfigSchema } from 'openclaw/plugin-sdk/core';
import {
  getSessionEntry,
  getSessionEntryAsync,
  resolveStorePath,
  type SessionEntry,
} from 'openclaw/plugin-sdk/session-store-runtime';

import type {
  ChannelMessageActionName,
  ChannelPlugin,
  OpenClawConfig,
  OpenClawPluginApi,
  PluginRuntime,
  RuntimeLogger,
} from 'openclaw/plugin-sdk/core';
import type { ChannelMessageActionAdapter } from 'openclaw/plugin-sdk/channel-contract';
import type { RuntimeEnv } from 'openclaw/plugin-sdk/runtime-env';
import type { WizardPrompter } from 'openclaw/plugin-sdk/setup';

/** Legacy config type alias preserved for minimal diff across plugin files. */
export type ClawdbotConfig = OpenClawConfig;

export type {
  ChannelMessageActionAdapter,
  ChannelMessageActionName,
  ChannelPlugin,
  OpenClawConfig,
  OpenClawPluginApi,
  PluginRuntime,
  RuntimeEnv,
  RuntimeLogger,
  SessionEntry,
  WizardPrompter,
};

export {
  createReplyPrefixContext,
  createTypingCallbacks,
  emptyPluginConfigSchema,
  getSessionEntry,
  getSessionEntryAsync,
  jsonResult,
  resolveDefaultAgentId,
  resolveStorePath,
};

/**
 * Extract reaction parameters from raw action params.
 * Returns emoji, remove flag, and isEmpty indicator.
 */
export function readReactionParams(
  params: Record<string, unknown>,
  opts?: { removeErrorMessage?: string },
): { emoji: string; remove: boolean; isEmpty: boolean } {
  const raw = params.emoji ?? params.reaction ?? params.type;
  const emoji = typeof raw === 'string' ? raw.trim() : '';
  const remove = Boolean(params.remove ?? params.unreact);
  const isEmpty = !emoji && !remove;

  if (remove && !emoji && opts?.removeErrorMessage) {
    throw new Error(opts.removeErrorMessage);
  }

  return { emoji, remove, isEmpty };
}

export interface ResolveSenderCommandAuthorizationParams {
  rawBody: string;
  cfg: OpenClawConfig;
  isGroup: boolean;
  dmPolicy: 'open' | 'pairing' | 'allowlist' | 'disabled';
  configuredAllowFrom: string[];
  configuredGroupAllowFrom?: string[];
  senderId: string;
  isSenderAllowed: (senderId: string, allowFrom: string[]) => boolean;
  readAllowFromStore: () => Promise<string[]>;
  shouldComputeCommandAuthorized: (rawBody: string, cfg: OpenClawConfig) => boolean;
  resolveCommandAuthorizedFromAuthorizers?: (params: {
    useAccessGroups: boolean;
    authorizers: Array<{ configured: boolean; allowed: boolean }>;
  }) => boolean;
}

export interface ResolveSenderCommandAuthorizationResult {
  shouldComputeAuth: boolean;
  effectiveAllowFrom: string[];
  effectiveGroupAllowFrom: string[];
  senderAllowedForCommands: boolean;
  commandAuthorized: boolean | undefined;
}

/**
 * Drop-in replacement for `openclaw/plugin-sdk/command-auth`'s
 * `resolveSenderCommandAuthorization`, which was retired before 2026.11.
 * Uses the supported `resolveDmGroupAccessWithLists` helper from
 * `openclaw/plugin-sdk/channel-policy` with identical semantics.
 */
export async function resolveSenderCommandAuthorization(
  params: ResolveSenderCommandAuthorizationParams,
): Promise<ResolveSenderCommandAuthorizationResult> {
  const shouldComputeAuth = params.shouldComputeCommandAuthorized(params.rawBody, params.cfg);
  const storeAllowFrom =
    !params.isGroup && params.dmPolicy !== 'allowlist' && params.dmPolicy !== 'open'
      ? await params.readAllowFromStore().catch(() => [])
      : [];

  const access = resolveDmGroupAccessWithLists({
    isGroup: params.isGroup,
    dmPolicy: params.dmPolicy,
    groupPolicy: 'allowlist',
    allowFrom: params.configuredAllowFrom,
    groupAllowFrom: params.configuredGroupAllowFrom ?? [],
    storeAllowFrom,
    isSenderAllowed: (allowFrom) => params.isSenderAllowed(params.senderId, allowFrom),
  });

  const effectiveAllowFrom = access.effectiveAllowFrom;
  const effectiveGroupAllowFrom = access.effectiveGroupAllowFrom;
  const useAccessGroups = (params.cfg.commands as { useAccessGroups?: boolean } | undefined)?.useAccessGroups !== false;
  const senderAllowedForCommands = params.isSenderAllowed(
    params.senderId,
    params.isGroup ? effectiveGroupAllowFrom : effectiveAllowFrom,
  );
  const ownerAllowedForCommands = params.isSenderAllowed(params.senderId, effectiveAllowFrom);
  const groupAllowedForCommands = params.isSenderAllowed(params.senderId, effectiveGroupAllowFrom);

  return {
    shouldComputeAuth,
    effectiveAllowFrom,
    effectiveGroupAllowFrom,
    senderAllowedForCommands,
    commandAuthorized: shouldComputeAuth
      ? (params.resolveCommandAuthorizedFromAuthorizers?.({
          useAccessGroups,
          authorizers: [
            { configured: effectiveAllowFrom.length > 0, allowed: ownerAllowedForCommands },
            { configured: effectiveGroupAllowFrom.length > 0, allowed: groupAllowedForCommands },
          ],
        }) ?? senderAllowedForCommands)
      : undefined,
  };
}

/**
 * Safely resolve default agent ID without throwing under OpenClaw >=2026.11
 * multi-agent `agents.ownership = "explicit"` configurations.
 */
export function tryResolveDefaultAgentId(cfg: OpenClawConfig): string | undefined {
  try {
    const id = resolveDefaultAgentId(cfg as Record<string, unknown>);
    return typeof id === 'string' && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function resolveCandidateSessionKeys(cfg: OpenClawConfig, sessionKey: string): string[] {
  const key = sessionKey.trim().toLowerCase();
  if (!key) return [];
  const defaultAgentId = tryResolveDefaultAgentId(cfg);
  if (!defaultAgentId) return [key];
  const fallbackKey = key.replace(/^(agent):[^:]+:/, `$1:${defaultAgentId}:`);
  return fallbackKey !== key ? [key, fallbackKey] : [key];
}

function resolveConfiguredStorePath(cfg: OpenClawConfig, agentId: string): string | undefined {
  const cfgWithSession = cfg as { session?: { store?: string }; sessions?: { store?: string } };
  const rawStore = cfgWithSession.session?.store ?? cfgWithSession.sessions?.store;
  try {
    return resolveStorePath(rawStore, { agentId });
  } catch {
    return undefined;
  }
}

/**
 * Async session-store lookup backed by OpenClaw 2026.11 `getSessionEntryAsync`.
 * Preferred over sync SQLite reads (sync APIs are scheduled for removal in Jan 2027).
 */
export async function readSessionEntryAsync(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
}): Promise<SessionEntry | undefined> {
  const candidateKeys = resolveCandidateSessionKeys(params.cfg, params.sessionKey);
  if (candidateKeys.length === 0) return undefined;
  const storePath = resolveConfiguredStorePath(params.cfg, params.agentId);
  for (const sessionKey of candidateKeys) {
    try {
      const entry = await getSessionEntryAsync({
        agentId: params.agentId,
        storePath,
        sessionKey,
      });
      if (entry) return entry;
    } catch {
      // Try next candidate key
    }
  }
  return undefined;
}

/**
 * Synchronous session-store lookup wrapper for callers that cannot yet be async.
 */
export function readSessionEntrySync(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
}): SessionEntry | undefined {
  const candidateKeys = resolveCandidateSessionKeys(params.cfg, params.sessionKey);
  if (candidateKeys.length === 0) return undefined;
  const storePath = resolveConfiguredStorePath(params.cfg, params.agentId);
  for (const sessionKey of candidateKeys) {
    try {
      const entry = getSessionEntry({
        agentId: params.agentId,
        storePath,
        sessionKey,
      });
      if (entry) return entry;
    } catch {
      // Try next candidate key
    }
  }
  return undefined;
}

export interface OpenClawRuntimeNotice {
  kind: 'session_started' | 'auto_compaction' | string;
  sessionId?: string;
}

const NEW_SESSION_NOTICE_RE = /^🧭\s+New session:\s+([0-9a-f-]{8,64})$/i;
const AUTO_COMPACTION_NOTICE_RE = /^🧹\s+Auto-compaction complete(?:[\s:(].*)?\.$/i;

/**
 * Detect host runtime prefix notices (new session / auto-compaction) without
 * requiring any OpenClaw core patch (`openclaw-core-reply-notices-v2`).
 * Prefers explicit `channelData.openclawRuntimeNotice` if supplied by a host
 * and falls back strictly to exact single-line host notice format.
 */
export function detectOpenClawRuntimeNotice(payload: {
  text?: string;
  channelData?: Record<string, unknown>;
} | null | undefined): OpenClawRuntimeNotice | null {
  if (!payload || typeof payload !== 'object') return null;
  const explicit = payload.channelData?.openclawRuntimeNotice;
  if (explicit && typeof explicit === 'object') {
    const kind = (explicit as { kind?: unknown }).kind;
    if (typeof kind === 'string' && kind.trim()) {
      const sessionId = (explicit as { sessionId?: unknown }).sessionId;
      return {
        kind: kind.trim(),
        ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
      };
    }
  }
  if (typeof payload.text !== 'string') return null;
  const trimmed = payload.text.trim();
  if (!trimmed || trimmed.includes('\n')) return null;
  const sessionMatch = NEW_SESSION_NOTICE_RE.exec(trimmed);
  if (sessionMatch) {
    return { kind: 'session_started', sessionId: sessionMatch[1] };
  }
  if (AUTO_COMPACTION_NOTICE_RE.test(trimmed)) {
    return { kind: 'auto_compaction' };
  }
  return null;
}

/**
 * Read current runtime config across OpenClaw versions:
 * >=2026.11 uses `runtime.config.current()`, while older runtimes/mocks used `runtime.config.loadConfig()`.
 */
export function loadRuntimeConfig(runtime: PluginRuntime | undefined | null): OpenClawConfig {
  const cfgApi = (runtime as { config?: { current?: () => OpenClawConfig; loadConfig?: () => OpenClawConfig } } | null | undefined)?.config;
  if (typeof cfgApi?.current === 'function') {
    return cfgApi.current();
  }
  if (typeof cfgApi?.loadConfig === 'function') {
    return cfgApi.loadConfig();
  }
  return {} as OpenClawConfig;
}
