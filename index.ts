/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * OpenClaw Lark/Feishu plugin entry point.
 *
 * Registers the Feishu channel and all tool families:
 * doc, wiki, drive, perm, bitable, task, calendar.
 */

import type { OpenClawPluginApi } from './src/core/sdk-compat';
import { emptyPluginConfigSchema } from './src/core/sdk-compat';
import { feishuPlugin } from './src/channel/plugin';
import {
  evaluateFeishuMessageSending,
  evaluateFeishuReplyPayloadSending,
} from './src/messaging/outbound/outbound';
import {
  finalizeRestartRecoveryFailure,
  markGatewayStopping,
  observeRestartRecoveryRunStarted,
  observeRestartRecoveryToolEvent,
} from './src/card/restart-card-recovery';
import {
  clearBackgroundTaskCardTimers,
  maybeDeliverBackgroundYieldAcknowledgment,
  noteRunStarted,
  observeBackgroundContinuationToolResult,
  observeBackgroundContinuationToolStart,
  observeBackgroundRunLlmMetrics,
  observeBackgroundRunUsageEvent,
  recordSessionKeyIdentity,
  scheduleBackgroundTaskCardIdleFinalize,
} from './src/card/background-task-card';
import { getResolvedConfig, LarkClient } from './src/core/lark-client';
import { registerOapiTools } from './src/tools/oapi/index';
import { registerFeishuMcpDocTools } from './src/tools/mcp/doc/index';
import { registerFeishuOAuthTool } from './src/tools/oauth';
import { registerFeishuOAuthBatchAuthTool } from './src/tools/oauth-batch-auth';
import { registerAskUserQuestionTool } from './src/tools/ask-user-question';
import {
  analyzeTrace,
  formatDiagReportCli,
  formatTraceOutput,
  runDiagnosis,
  traceByMessageId,
} from './src/commands/diagnose';
import { registerCommands } from './src/commands/index';
import { larkLogger } from './src/core/lark-logger';
import { emitSecurityWarnings } from './src/core/security-check';
import {
  resolveActiveController,
  routeAgentEndToActiveController,
  routeAgentEventToActiveController,
  routeLlmMetricsToActiveController,
  routePreToolAssistantMessageToActiveController,
  routeToolHookToActiveController,
} from './src/card/streaming-card-controller';
import { registerFeedbackDashboard } from './src/feedback/dashboard';
import { registerFeedbackPortal } from './src/feedback/portal.js';
import { closeFeedbackStores, recordSkillUsedEvent } from './src/feedback/store';
import { sanitizeParamsForLog } from './src/card/reasoning-utils';

const log = larkLogger('plugin');

const SKILL_READ_TOOLS = new Set([
  'read',
  'read_file',
  'read_text_file',
  'mcp__filesystem__read_file',
  'mcp__filesystem__read_text_file',
]);

function extractSkillReadEvent(event: any, ctx: any): Record<string, unknown> | undefined {
  const toolName = typeof event?.toolName === 'string' ? event.toolName.trim() : '';
  if (!SKILL_READ_TOOLS.has(toolName.toLowerCase()) || event?.error) return undefined;
  const candidates = [
    ...(Array.isArray(event?.derivedPaths) ? event.derivedPaths : []),
    event?.params?.path,
    event?.params?.file_path,
    event?.params?.filePath,
  ];
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim().replaceAll('\\', '/');
    if (!/(?:^|\/)skills\//i.test(normalized) || !/\/SKILL\.md$/i.test(normalized)) continue;
    const segments = normalized.split('/').filter(Boolean);
    const skillFileIndex = segments.findLastIndex((segment) => segment.toLowerCase() === 'skill.md');
    const skillName = skillFileIndex > 0 ? segments[skillFileIndex - 1] : '';
    const skillsIndex = segments
      .slice(0, skillFileIndex)
      .findLastIndex((segment) => segment.toLowerCase() === 'skills');
    if (!skillName || skillsIndex < 0 || !/^[A-Za-z0-9._:-]{1,128}$/.test(skillName)) continue;
    const skillSource =
      normalized.includes('/node_modules/') ||
      normalized.includes('/plugins/cache/') ||
      normalized.includes('/skills/.system/')
        ? 'bundled'
        : 'workspace';
    return {
      type: 'skill.used',
      runId: event.runId ?? ctx?.runId,
      sessionKey: ctx?.sessionKey,
      sessionId: ctx?.sessionId,
      agentId: ctx?.agentId,
      skillName,
      skillSource,
      activation: 'read',
      skillFile: segments.slice(skillsIndex).join('/'),
      toolName,
      toolCallId: event.toolCallId ?? ctx?.toolCallId,
      ts: Date.now(),
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Re-exports for external consumers
// ---------------------------------------------------------------------------

export { monitorFeishuProvider } from './src/channel/monitor';
export { sendMessageFeishu, sendCardFeishu, updateCardFeishu, editMessageFeishu } from './src/messaging/outbound/send';
export { getMessageFeishu } from './src/messaging/outbound/fetch';
export {
  uploadImageLark,
  uploadFileLark,
  sendImageLark,
  sendFileLark,
  sendAudioLark,
  uploadAndSendMediaLark,
} from './src/messaging/outbound/media';
export {
  sendTextLark,
  sendCardLark,
  sendCardByCardIdLark,
  sendMediaLark,
  type SendTextLarkParams,
  type SendCardLarkParams,
  type SendCardByCardIdLarkParams,
  type SendMediaLarkParams,
} from './src/messaging/outbound/deliver';
export { type FeishuChannelData } from './src/messaging/outbound/outbound';
export { probeFeishu } from './src/channel/probe';
export {
  addReactionFeishu,
  removeReactionFeishu,
  listReactionsFeishu,
  FeishuEmoji,
  VALID_FEISHU_EMOJI_TYPES,
} from './src/messaging/outbound/reactions';
export { forwardMessageFeishu } from './src/messaging/outbound/forward';
export {
  updateChatFeishu,
  addChatMembersFeishu,
  removeChatMembersFeishu,
  listChatMembersFeishu,
} from './src/messaging/outbound/chat-manage';
export { feishuMessageActions } from './src/messaging/outbound/actions';
export {
  mentionedBot,
  nonBotMentions,
  extractMessageBody,
  formatMentionForText,
  formatMentionForCard,
  formatMentionAllForText,
  formatMentionAllForCard,
  buildMentionedMessage,
  buildMentionedCardContent,
  type MentionInfo,
} from './src/messaging/inbound/mention';
export { feishuPlugin } from './src/channel/plugin';
export type {
  MessageContext,
  RawMessage,
  RawSender,
  FeishuMessageContext,
  FeishuReactionCreatedEvent,
} from './src/messaging/types';
export { handleFeishuReaction } from './src/messaging/inbound/reaction-handler';
export { parseMessageEvent } from './src/messaging/inbound/parse';
export { checkMessageGate } from './src/messaging/inbound/gate';
export { isMessageExpired } from './src/messaging/inbound/dedup';

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

const plugin = {
  id: 'openclaw-lark',
  name: 'Feishu',
  description: 'Lark/Feishu channel plugin with im/doc/wiki/drive/task/calendar tools',
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi): void {
    LarkClient.setRuntime(api.runtime);
    api.registerChannel({ plugin: feishuPlugin });

    registerFeedbackDashboard(api);
    registerFeedbackPortal(api);
    const feedbackRetryTimers = new Set<NodeJS.Timeout>();
    const persistSkillEvent = (event: Record<string, unknown>, attempt = 0): void => {
      const result = recordSkillUsedEvent(event, { logger: api.logger });
      if (result?.reason === 'turn_not_found' && attempt < 2) {
        const delayMs = attempt === 0 ? 250 : 1000;
        const timer = setTimeout(() => {
          feedbackRetryTimers.delete(timer);
          persistSkillEvent(event, attempt + 1);
        }, delayMs);
        timer.unref?.();
        feedbackRetryTimers.add(timer);
      }
    };
    api.on('gateway_stop', () => {
      markGatewayStopping();
      clearBackgroundTaskCardTimers();
      for (const timer of feedbackRetryTimers) clearTimeout(timer);
      feedbackRetryTimers.clear();
      closeFeedbackStores();
    });

    // ========================================

    // Register OAPI tools (calendar, task - using Feishu Open API directly)
    registerOapiTools(api);

    // Register MCP doc tools (using Model Context Protocol)
    registerFeishuMcpDocTools(api);

    // Register OAuth tool (UAT device flow authorization)
    registerFeishuOAuthTool(api);

    // Register OAuth batch auth tool (batch authorization for all app scopes)
    registerFeishuOAuthBatchAuthTool(api);

    // Register AskUserQuestion tool (interactive card-based user prompting)
    registerAskUserQuestionTool(api);

    (api as any).agent.events.registerAgentEventSubscription({
      id: 'feishu-streaming-card-events',
      description: 'Route publishable commentary and exact tool lifecycle events to the active Feishu card',
      streams: ['item', 'tool', 'plan', 'lifecycle', 'codex_app_server.usage'],
      handle: (event: unknown) => {
        observeBackgroundRunUsageEvent(event as any);
        routeAgentEventToActiveController(event);
      },
    });
    // Cache only run-bound scalar metadata, never prompts or assistant bodies.
    (api as any).on('llm_input', (event: any, ctx: any) => {
      const sessionKey = ctx?.sessionKey ?? event?.sessionKey;
      const runId = event?.runId ?? ctx?.runId;
      const sessionId = event?.sessionId ?? ctx?.sessionId;
      noteRunStarted({
        sessionKey,
        runId,
        sessionId,
        agentId: ctx?.agentId,
      });
      observeBackgroundRunLlmMetrics('input', event, ctx);
      const handled = routeLlmMetricsToActiveController('input', event, ctx);
      if (!handled && sessionKey) {
        const active = resolveActiveController({ runId, sessionKey, channelId: 'feishu' });
        if (!active) {
          const fallbackCfg = LarkClient.globalConfig;
          const resolvedCfg = fallbackCfg ? getResolvedConfig(fallbackCfg) : null;
          void observeRestartRecoveryRunStarted({ sessionKey, runId, sessionId, cfg: resolvedCfg }).catch((err) => {
            log.warn(`restart recovery run-start card update failed: ${String(err)}`);
          });
        }
      }
    });
    (api as any).on('llm_output', (event: any, ctx: any) => {
      recordSessionKeyIdentity(ctx?.sessionKey ?? event?.sessionKey, event?.sessionId ?? ctx?.sessionId);
      observeBackgroundRunLlmMetrics('output', event, ctx);
      routeLlmMetricsToActiveController('output', event, ctx);
    });
    // Strictly synchronous read-only observer: captures non-commentary pre-tool
    // progress text before OpenClaw deferBlockReplyDelivery discards earlier turns.
    (api as any).on('before_message_write', (event: any, ctx: any) => {
      routePreToolAssistantMessageToActiveController(event, ctx);
    });
    (api as any).on('before_agent_finalize', async (event: any, ctx: any) => {
      if (event?.runId && ctx?.runId && event.runId !== ctx.runId) {
        return { action: 'continue' };
      }
      const controller = resolveActiveController({
        runId: event?.runId ?? ctx?.runId,
        sessionKey: ctx?.sessionKey ?? event?.sessionKey,
        agentId: ctx?.agentId,
        channelId: ctx?.channelId,
        trigger: ctx?.trigger,
        silentExpected: ctx?.silentExpected,
      });
      if (!controller) return { action: 'continue' };
      return controller.beforeFinalize(event, ctx);
    });
    (api as any).on('reply_payload_sending', (event: any, ctx: any) => {
      return evaluateFeishuReplyPayloadSending(event, ctx);
    });
    (api as any).on('message_sending', (event: any, ctx: any) => {
      return evaluateFeishuMessageSending(event, ctx);
    });
    (api as any).on('agent_end', async (event: any, ctx: any) => {
      const runId = event.runId ?? ctx?.runId;
      const sessionKey = ctx?.sessionKey ?? event?.sessionKey;
      if (event.success) {
        const active = resolveActiveController({
          runId,
          sessionKey,
          channelId: ctx?.channelId ?? 'feishu',
          trigger: ctx?.trigger,
          silentExpected: ctx?.silentExpected,
        });
        if (!active) {
          scheduleBackgroundTaskCardIdleFinalize({ sessionKey, runId });
        }
        return;
      }
      const handledError = await routeAgentEndToActiveController({
        runId,
        sessionKey,
        error: event.error,
        trigger: ctx?.trigger,
        silentExpected: ctx?.silentExpected,
      });
      if (!handledError && sessionKey) {
        const fallbackCfg = LarkClient.globalConfig;
        const resolvedCfg = fallbackCfg ? getResolvedConfig(fallbackCfg) : null;
        await finalizeRestartRecoveryFailure({
          sessionKey,
          runId,
          error: event.error,
          cfg: resolvedCfg,
        }).catch((err) => {
          log.warn(`restart recovery failure finalization failed: ${String(err)}`);
        });
      }
    });

    api.on('before_tool_call', (event, ctx) => {
      observeBackgroundContinuationToolStart(event as any, ctx as any);
      const handledToolStart = routeToolHookToActiveController('start', event, ctx);
      if (!handledToolStart && ctx.sessionKey) {
        const active = resolveActiveController({
          runId: (event as any).runId ?? (ctx as any).runId,
          sessionKey: ctx.sessionKey,
          channelId: 'feishu',
        });
        if (!active) {
          const fallbackCfg = LarkClient.globalConfig;
          const resolvedCfg = fallbackCfg ? getResolvedConfig(fallbackCfg) : null;
          void observeRestartRecoveryToolEvent({
            phase: 'start',
            sessionKey: ctx.sessionKey,
            toolName: event.toolName,
            cfg: resolvedCfg,
          }).catch((err) => {
            log.warn(`restart recovery tool-start card update failed: ${String(err)}`);
          });
        }
      }
      if (!event.toolName.startsWith('feishu_')) return;
      const paramsPreview = sanitizeParamsForLog(event.params);
      log.info(`tool call: ${event.toolName} session=${ctx.sessionKey ?? '-'} params=${paramsPreview}`);
    });

    api.on('after_tool_call', (event, ctx) => {
      observeBackgroundContinuationToolResult(event as any, ctx as any);
      const handledToolEnd = routeToolHookToActiveController('result', event, ctx);
      if (!handledToolEnd && ctx.sessionKey) {
        const active = resolveActiveController({
          runId: (event as any).runId ?? (ctx as any).runId,
          sessionKey: ctx.sessionKey,
          channelId: 'feishu',
        });
        if (!active) {
          const fallbackCfg = LarkClient.globalConfig;
          const resolvedCfg = fallbackCfg ? getResolvedConfig(fallbackCfg) : null;
          void observeRestartRecoveryToolEvent({
            phase: 'result',
            sessionKey: ctx.sessionKey,
            toolName: event.toolName,
            durationMs: event.durationMs,
            error: event.error,
            cfg: resolvedCfg,
          }).catch((err) => {
            log.warn(`restart recovery tool-result card update failed: ${String(err)}`);
          });
        }
      }
      if ((event.toolName === 'sessions_yield' || event.toolName === 'dispatch_action') && !event.error) {
        const active = resolveActiveController({
          runId: (event as any).runId ?? (ctx as any).runId,
          sessionKey: ctx.sessionKey,
          agentId: (ctx as any).agentId,
          channelId: 'feishu',
        });
        if (!active) {
          const fallbackCfg = LarkClient.globalConfig;
          const resolvedCfg = fallbackCfg ? getResolvedConfig(fallbackCfg) : null;
          void maybeDeliverBackgroundYieldAcknowledgment({
            event: event as any,
            ctx: ctx as any,
            cfg: resolvedCfg,
            hasActiveController: false,
          }).catch((err) => {
            log.warn(`background yield acknowledgment card delivery failed: ${String(err)}`);
          });
        }
      }
      const skillEvent = extractSkillReadEvent(event, ctx);
      if (skillEvent) persistSkillEvent(skillEvent);
      if (!event.toolName.startsWith('feishu_')) return;
      if (event.error) {
        log.error(
          `tool fail: ${event.toolName} session=${ctx.sessionKey ?? '-'} ${event.error} (${event.durationMs ?? 0}ms)`,
        );
      } else {
        log.info(`tool done: ${event.toolName} session=${ctx.sessionKey ?? '-'} ok (${event.durationMs ?? 0}ms)`);
      }
    });

    // ---- Diagnostic commands ----

    // CLI: openclaw feishu-diagnose [--trace <messageId>]
    api.registerCli(
      (ctx) => {
        ctx.program
          .command('feishu-diagnose')
          .description('运行飞书插件诊断，检查配置、连通性和权限状态')
          .option('--trace <messageId>', '按 message_id 追踪完整处理链路')
          .option('--analyze', '分析追踪日志（需配合 --trace 使用）')
          .action(async (opts: { trace?: string; analyze?: boolean }) => {
            try {
              if (opts.trace) {
                const lines = await traceByMessageId(opts.trace);
                // eslint-disable-next-line no-console -- CLI 命令直接输出到终端
                console.log(formatTraceOutput(lines, opts.trace));
                if (opts.analyze && lines.length > 0) {
                  // eslint-disable-next-line no-console -- CLI 命令直接输出到终端
                  console.log(analyzeTrace(lines, opts.trace));
                }
              } else {
                const report = await runDiagnosis({
                  config: ctx.config,
                  logger: ctx.logger,
                });
                // eslint-disable-next-line no-console -- CLI 命令直接输出到终端
                console.log(formatDiagReportCli(report));
                if (report.overallStatus === 'unhealthy') {
                  process.exitCode = 1;
                }
              }
            } catch (err) {
              ctx.logger.error(`诊断命令执行失败: ${err}`);
              process.exitCode = 1;
            }
          });
      },
      { commands: ['feishu-diagnose'] },
    );

    // Chat commands: /feishu_diagnose, /feishu_doctor, /feishu_auth, /feishu
    registerCommands(api);

    // ---- Multi-account security checks ----
    if (api.config) {
      emitSecurityWarnings(api.config, api.logger);
    }
  },
};

export default plugin;
