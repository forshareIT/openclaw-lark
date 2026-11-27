/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Zod-based configuration schema for the OpenClaw Lark/Feishu channel plugin.
 *
 * Provides runtime validation, sensible defaults, and cross-field refinements
 * so that every consuming module can rely on well-typed configuration objects.
 */

import { toJSONSchema, z } from 'zod';
import { VALID_FEISHU_EMOJI_TYPES } from '../messaging/outbound/reactions';

export { z };

// ---------------------------------------------------------------------------
// Shared micro-schemas
// ---------------------------------------------------------------------------

const DmPolicyEnum = z.enum(['open', 'pairing', 'allowlist', 'disabled']);
const GroupPolicyEnum = z.enum(['open', 'allowlist', 'disabled']);
const ConnectionModeEnum = z.enum(['websocket', 'webhook']);
const ReplyModeValue = z.enum(['auto', 'static', 'streaming']);
const ReplyModeSchema = z
  .union([
    ReplyModeValue,
    z.object({
      default: ReplyModeValue.optional(),
      group: ReplyModeValue.optional(),
      direct: ReplyModeValue.optional(),
    }),
  ])
  .optional();
const ChunkModeEnum = z.enum(['newline', 'paragraph', 'none']);

const DomainSchema = z.union([z.literal('feishu'), z.literal('lark'), z.string().regex(/^https:\/\//)]).optional();

const AllowFromSchema = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    if (v === undefined || v == null) return undefined;
    return Array.isArray(v) ? v : [v];
  });

const ToolPolicySchema = z
  .object({
    allow: z.array(z.string()).optional(),
    deny: z.array(z.string()).optional(),
  })
  .optional();

const FeishuToolsFlagSchema = z
  .object({
    doc: z.boolean().optional(),
    wiki: z.boolean().optional(),
    drive: z.boolean().optional(),
    perm: z.boolean().optional(),
    scopes: z.boolean().optional(),
  })
  .optional();

const FeishuFooterSchema = z
  .object({
    status: z.boolean().optional(),
    elapsed: z.boolean().optional(),
    tokens: z.boolean().optional(),
    cache: z.boolean().optional(),
    context: z.boolean().optional(),
    model: z.boolean().optional(),
    sessionId: z.boolean().optional(),
  })
  .optional();

/** Bounded, untrusted reply/forward context passed to the agent. */
export const FeishuReplyContextSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxChars: z.number().int().min(1000).max(20000).optional(),
    perMessageMaxChars: z.number().int().min(200).max(2000).optional(),
    structuredMaxChars: z.number().int().min(4000).max(50000).optional(),
    maxItems: z.number().int().min(1).max(100).optional(),
    structuredForward: z.boolean().optional(),
    retrieval: z.enum(['off', 'on-truncation', 'always']).optional(),
  })
  .optional();

const BlockStreamingCoalesceSchema = z
  .object({
    minChars: z.number().optional(),
    maxChars: z.number().optional(),
    idleMs: z.number().optional(),
  })
  .optional();

const MarkdownConfigSchema = z
  .object({
    tables: z.enum(['off', 'bullets', 'code']).optional(),
  })
  .optional();

const HeartbeatSchema = z
  .object({
    every: z.string().optional(),
    activeHours: z
      .object({
        start: z.string().optional(),
        end: z.string().optional(),
        timezone: z.string().optional(),
      })
      .optional(),
    target: z.string().optional(),
    to: z.string().optional(),
    prompt: z.string().optional(),
    accountId: z.string().optional(),
  })
  .optional();

const CapabilitiesSchema = z
  .object({
    image: z.boolean().optional(),
    audio: z.boolean().optional(),
    video: z.boolean().optional(),
  })
  .optional();

const DedupSchema = z
  .object({
    ttlMs: z.number().optional(), // default 43200000 (12h)
    maxEntries: z.number().optional(), // default 5000
  })
  .optional();

const AllowBotsSchema = z.union([z.boolean(), z.literal('mentions')]).optional();
const GroupReplyStyleSchema = z.enum(['direct-parity', 'concise']).optional();

const ReactionNotificationModeSchema = z.enum(['off', 'own', 'all']).optional();

const TypingIndicatorEmojiSchema = z
  .string()
  .trim()
  .refine((value) => VALID_FEISHU_EMOJI_TYPES.has(value), {
    message: 'typingIndicatorEmoji must be a valid Feishu emoji type',
  })
  .optional();

const FeedbackConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    contentMode: z.enum(['none', 'preview', 'full']).optional(),
    promptPreviewChars: z.number().int().min(0).max(10000).optional(),
    answerPreviewChars: z.number().int().min(0).max(50000).optional(),
    databasePath: z.string().trim().min(1).optional(),
    retentionDays: z.number().int().min(1).max(3650).optional(),
    cleanupEnabled: z.boolean().optional(),
    storage: z.object({
      path: z.string().trim().min(1).optional(),
      databasePath: z.string().trim().min(1).optional(),
      cleanupEnabled: z.boolean().optional(),
      retentionDays: z.number().int().min(1).max(3650).optional(),
      contentRetentionDays: z.number().int().min(1).max(3650).optional(),
      contentMode: z.enum(['none', 'preview', 'full']).optional(),
      maxPromptChars: z.number().int().min(0).max(100000).optional(),
      maxAnswerChars: z.number().int().min(0).max(200000).optional(),
    }).optional(),
    nativeReactions: z.boolean().optional(),
    identityDisplay: z.enum(['none', 'off', 'positive-only', 'all']).optional(),
    maxVisibleNames: z.number().int().min(0).max(8).optional(),
    identityRetentionDays: z.number().int().min(1).max(365).optional(),
    cardRefresh: z.boolean().optional(),
    reasonCatalog: z.array(z.object({
      code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
      label: z.string().trim().min(1).max(60),
      active: z.boolean().optional(),
    })).max(68).optional(),
    portal: z.object({
      enabled: z.boolean().optional(),
      publicUrl: z.string().url().optional(),
      brand: z.enum(['feishu', 'lark']).optional(),
    }).optional(),
    identity: z
      .object({
        display: z.enum(['none', 'off', 'positive-only', 'all']).optional(),
        maxVisibleNames: z.number().int().min(0).max(8).optional(),
        retentionDays: z.number().int().min(1).max(365).optional(),
      })
      .optional(),
    card: z.object({ refresh: z.boolean().optional() }).optional(),
    dashboard: z.object({ enabled: z.boolean().optional() }).optional(),
  })
  .optional();

export const UATConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    allowedScopes: z.array(z.string()).optional(),
    blockedScopes: z.array(z.string()).optional(),
  })
  .optional();

const DmConfigSchema = z
  .object({
    historyLimit: z.number().optional(),
  })
  .optional();

// ---------------------------------------------------------------------------
// Group schema
// ---------------------------------------------------------------------------

export const FeishuGroupSchema = z.object({
  groupPolicy: GroupPolicyEnum.optional(),
  requireMention: z.boolean().optional(),
  respondToMentionAll: z.boolean().optional(),
  tools: ToolPolicySchema,
  skills: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  allowFrom: AllowFromSchema,
  systemPrompt: z.string().optional(),
  groupReplyStyle: GroupReplyStyleSchema,
  allowBots: AllowBotsSchema,
  allowBotFrom: AllowFromSchema,
  allowBotMessageTypes: z.array(z.string()).optional(),
  topicReply: z.boolean().optional(),
  replyContext: FeishuReplyContextSchema,
  // When true, bot-to-bot replies are allowed to stay inside a thread/topic
  // instead of being forced to the main chat (relaxes the #32980 guard).
  replyInThread: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Account config schema (same shape as top-level minus `accounts`)
// ---------------------------------------------------------------------------

export const FeishuAccountConfigSchema = z.object({
  appId: z.string().optional(),
  appSecret: z.string().optional(),
  encryptKey: z.string().optional(),
  verificationToken: z.string().optional(),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  domain: DomainSchema,
  connectionMode: ConnectionModeEnum.optional(),
  webhookPath: z.string().optional(),
  webhookPort: z.number().optional(),
  dmPolicy: DmPolicyEnum.optional(),
  allowFrom: AllowFromSchema,
  groupPolicy: GroupPolicyEnum.optional(),
  groupAllowFrom: AllowFromSchema,
  requireMention: z.boolean().optional(),
  respondToMentionAll: z.boolean().optional(),
  groups: z.record(z.string(), FeishuGroupSchema).optional(),
  historyLimit: z.number().optional(),
  dmHistoryLimit: z.number().optional(),
  dms: DmConfigSchema,
  textChunkLimit: z.number().optional(),
  chunkMode: ChunkModeEnum.optional(),
  blockStreamingCoalesce: BlockStreamingCoalesceSchema,
  mediaMaxMb: z.number().optional(),
  heartbeat: HeartbeatSchema,
  replyMode: ReplyModeSchema,
  streaming: z.boolean().optional(),
  blockStreaming: z.boolean().optional(),
  toolUseDisplay: z
    .object({
      showFullPaths: z.boolean().optional(),
    })
    .optional(),
  progressDisplay: z.enum(['off', 'live', 'live-and-collapsed']).optional(),
  nativeProgress: z.boolean().optional(),
  bufferFinalUntilComplete: z.boolean().optional(),
  completionGuard: z.object({
    enabled: z.boolean().optional(),
    agentIds: z.array(z.string().min(1)).optional(),
    maxAttempts: z.number().int().min(0).max(1).optional(),
  }).strict().optional(),
  tools: FeishuToolsFlagSchema,
  footer: FeishuFooterSchema,
  markdown: MarkdownConfigSchema,
  configWrites: z.boolean().optional(),
  capabilities: CapabilitiesSchema,
  dedup: DedupSchema,
  reactionNotifications: ReactionNotificationModeSchema,
  typingIndicator: z.boolean().optional(),
  typingIndicatorEmoji: TypingIndicatorEmojiSchema,
  feedback: FeedbackConfigSchema,
  threadSession: z.boolean().optional(),
  topicReply: z.boolean().optional(),
  replyContext: FeishuReplyContextSchema,
  groupReplyStyle: GroupReplyStyleSchema,
  allowBots: AllowBotsSchema,
  allowBotFrom: AllowFromSchema,
  allowBotMessageTypes: z.array(z.string()).optional(),
  // Account-level default for letting bot-to-bot replies stay in a thread
  // (per-group `replyInThread` overrides this).
  replyInThread: z.boolean().optional(),
  uat: UATConfigSchema,
});

// ---------------------------------------------------------------------------
// Top-level Feishu config schema
// ---------------------------------------------------------------------------

export const FeishuConfigSchema = FeishuAccountConfigSchema.extend({
  accounts: z.record(z.string(), FeishuAccountConfigSchema).optional(),
}).superRefine((data, ctx) => {
  // When dmPolicy is "open", allowFrom must contain the wildcard "*".
  if (data.dmPolicy === 'open') {
    const list = data.allowFrom;
    const hasWildcard = Array.isArray(list) && list.includes('*');

    if (!hasWildcard) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowFrom'],
        message: 'When dmPolicy is "open", allowFrom must include "*" to permit all senders.',
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Auto-generated JSON Schema (single source of truth)
// ---------------------------------------------------------------------------

/**
 * JSON Schema derived from FeishuConfigSchema.
 *
 * - `io: "input"` exposes the input type for `.transform()` schemas (e.g. AllowFromSchema).
 * - `unrepresentable: "any"` degrades `.superRefine()` constraints to `{}`.
 * - `target: "draft-07"` matches the plugin system's expected JSON Schema version.
 */
export const FEISHU_CONFIG_JSON_SCHEMA: Record<string, unknown> = toJSONSchema(FeishuConfigSchema, {
  target: 'draft-07',
  io: 'input',
  unrepresentable: 'any',
});
