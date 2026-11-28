import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  detectOpenClawRuntimeNotice,
  loadRuntimeConfig,
  resolveSenderCommandAuthorization,
} from '../src/core/sdk-compat';
import { createFeedbackStore, resolveFeedbackConfig } from '../src/feedback/store';
import { createFeedbackPortalHandler } from '../src/feedback/portal.js';
import { resolveFeedbackAssetRoot } from '../src/feedback/portal-assets';

describe('OpenClaw 2026.11 compatibility layer', () => {
  it('resolves runtime config via current() on 2026.11 and falls back to loadConfig()', () => {
    const cfgCurrent = { channels: { feishu: { enabled: true } } };
    expect(loadRuntimeConfig({ config: { current: () => cfgCurrent } } as any)).toBe(cfgCurrent);
    const cfgLegacy = { channels: { feishu: { enabled: false } } };
    expect(loadRuntimeConfig({ config: { loadConfig: () => cfgLegacy } } as any)).toBe(cfgLegacy);
  });

  it('detects host runtime notices both via explicit channelData and unmodified 2026.11 text', () => {
    expect(
      detectOpenClawRuntimeNotice({
        text: 'anything',
        channelData: { openclawRuntimeNotice: { kind: 'session_started', sessionId: 'abc-123' } },
      }),
    ).toEqual({ kind: 'session_started', sessionId: 'abc-123' });

    expect(
      detectOpenClawRuntimeNotice({
        text: '🧭 New session: 12345678-1234-1234-1234-123456789abc',
      }),
    ).toEqual({ kind: 'session_started', sessionId: '12345678-1234-1234-1234-123456789abc' });

    expect(
      detectOpenClawRuntimeNotice({
        text: '🧹 Auto-compaction complete (saved 12k tokens).',
      }),
    ).toEqual({ kind: 'auto_compaction' });

    // Multi-line or ordinary business prose must never be stripped
    expect(
      detectOpenClawRuntimeNotice({
        text: '🧭 New session: 12345678-1234-1234-1234-123456789abc\nHere is the actual answer.',
      }),
    ).toBeNull();
    expect(detectOpenClawRuntimeNotice({ text: 'Normal reply text' })).toBeNull();
  });

  it('authorizes commands identically via resolveSenderCommandAuthorization', async () => {
    const allowed = await resolveSenderCommandAuthorization({
      rawBody: '/status',
      cfg: {} as any,
      isGroup: false,
      dmPolicy: 'allowlist',
      configuredAllowFrom: ['ou_alice'],
      senderId: 'ou_alice',
      isSenderAllowed: (id, list) => list.includes(id),
      readAllowFromStore: async () => [],
      shouldComputeCommandAuthorized: () => true,
    });
    expect(allowed.commandAuthorized).toBe(true);

    const denied = await resolveSenderCommandAuthorization({
      rawBody: '/status',
      cfg: {} as any,
      isGroup: false,
      dmPolicy: 'allowlist',
      configuredAllowFrom: ['ou_alice'],
      senderId: 'ou_bob',
      isSenderAllowed: (id, list) => list.includes(id),
      readAllowFromStore: async () => [],
      shouldComputeCommandAuthorized: () => true,
    });
    expect(denied.commandAuthorized).toBe(false);
  });

  it('initializes feedback-v1 FeedbackStore + Portal handler with ESM asset resolution', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-compat-test-'));
    try {
      const dbPath = path.join(tmp, 'feedback.sqlite');
      const cfg = {
        channels: {
          feishu: {
            feedback: {
              enabled: true,
              databasePath: dbPath,
              portal: { enabled: true, publicUrl: 'https://example.internal/plugins/openclaw-lark/feedback-portal' },
            },
          },
        },
      };
      const resolved = resolveFeedbackConfig(cfg as any, undefined);
      expect(resolved.enabled).toBe(true);
      expect(resolved.portal?.enabled).toBe(true);
      expect(resolved.storage.cleanupEnabled).toBe(false);

      const store = createFeedbackStore({ databasePath: dbPath, cleanupEnabled: false });
      try {
        const assetRoot = resolveFeedbackAssetRoot();
        expect(fs.existsSync(path.join(assetRoot, 'portal.html'))).toBe(true);
        const handler = createFeedbackPortalHandler({
          cfg,
          store,
          publicUrl: 'https://example.internal/plugins/openclaw-lark/feedback-portal',
          resolveStore: () => store,
          refresh: undefined,
          logger: undefined,
          assetRoot,
        });
        const headers: Record<string, string> = {};
        let status = 0;
        let body: any = Buffer.alloc(0);
        const res = {
          setHeader: (k: string, v: string) => { headers[k] = v; },
          writeHead: (code: number, h?: Record<string, string>) => {
            status = code;
            if (h) Object.assign(headers, h);
          },
          end: (chunk?: any) => {
            if (chunk) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          },
        };
        const handled = await handler(
          { method: 'GET', url: '/plugins/openclaw-lark/feedback-portal/', headers: {} },
          res,
        );
        expect(handled).toBe(true);
        expect(status).toBe(200);
        expect(body.toString('utf8')).toContain('<!doctype html>');
        handler.close();
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Q4 prompt, Markdown table & bot-to-bot optimizations', () => {
  it('declares messaging.defaultMarkdownTableMode = off so OpenClaw 2026.11 allows Markdown tables', async () => {
    const { feishuPlugin } = await import('../src/channel/plugin');
    expect(feishuPlugin.messaging?.defaultMarkdownTableMode).toBe('off');
  });

  it('injects direct-parity group guidance by default and respects concise opt-out', async () => {
    const { buildFeishuGroupSystemPrompt } = await import('../src/messaging/inbound/dispatch-builders');
    const defPrompt = buildFeishuGroupSystemPrompt(undefined, 'ou_bot_self');
    expect(defPrompt).toContain('Markdown tables');
    expect(defPrompt).toContain('direct message');
    expect(defPrompt).toContain('bot-to-bot loops');

    const concisePrompt = buildFeishuGroupSystemPrompt(undefined, 'ou_bot_self', { groupReplyStyle: 'concise' });
    expect(concisePrompt).not.toContain('Feishu group & topic reply quality');

    const alarmPrompt = buildFeishuGroupSystemPrompt('强制回复', 'ou_bot_self', { senderIsAllowlistedBot: true });
    expect(alarmPrompt).toContain('Allowlisted bot trigger');
    expect(alarmPrompt).toContain('NO_REPLY');
    expect(alarmPrompt).toContain('强制回复');
    expect(alarmPrompt).not.toContain('do not reply');
    expect(alarmPrompt).not.toContain('bot-to-bot loops');

    const alarmPromptNoCustom = buildFeishuGroupSystemPrompt(undefined, 'ou_bot_self', { senderIsAllowlistedBot: true });
    expect(alarmPromptNoCustom).toContain('Allowlisted bot trigger');
    expect(alarmPromptNoCustom).toContain('never return NO_REPLY');
    expect(alarmPromptNoCustom).not.toContain('do not reply');
    expect(defPrompt).not.toContain('Allowlisted bot trigger');
  });

  it('only auto-mentions peer bots with valid ou_ open_id and skips cli_ app IDs', async () => {
    const { resolveBotPeerForMention } = await import('../src/messaging/inbound/bot-content');
    expect(
      resolveBotPeerForMention({
        isGroup: true,
        senderIsBot: true,
        senderId: 'ou_peer_bot_123',
        senderName: 'PeerBot',
        mentions: [],
        botOpenId: 'ou_self',
      }),
    ).toEqual({ peerOpenId: 'ou_peer_bot_123', peerName: 'PeerBot' });

    expect(
      resolveBotPeerForMention({
        isGroup: true,
        senderIsBot: true,
        senderId: 'cli_9a31b280a1f3d101',
        senderName: 'Error-Detector',
        mentions: [],
        botOpenId: 'ou_self',
      }),
    ).toBeUndefined();
  });
});
