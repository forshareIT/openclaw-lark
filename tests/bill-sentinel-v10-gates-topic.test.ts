import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { FeishuConfig, LarkAccount } from '../src/core/types';
import { setLarkRuntime } from '../src/core/runtime-store';
import { checkMessageGate, resolveAllowBotFrom, resolveAllowBotMessageTypes } from '../src/messaging/inbound/gate';
import {
  clearFeishuOrdinaryGroupTopicRootsForTests,
  isKnownFeishuOrdinaryGroupTopicRoot,
  reloadFeishuOrdinaryGroupTopicRootsForTests,
  rememberFeishuOrdinaryGroupTopicRoot,
} from '../src/messaging/inbound/policy';
import type { MessageContext } from '../src/messaging/types';

const originalOpenClawHome = process.env.OPENCLAW_HOME;
const tempDirectories: string[] = [];

beforeAll(() => {
  setLarkRuntime({
    channel: {
      groups: {
        resolveGroupPolicy: () => ({ allowed: true, allowlistEnabled: false }),
        resolveRequireMention: ({ requireMentionOverride }: { requireMentionOverride?: boolean }): boolean =>
          requireMentionOverride ?? true,
      },
    },
  } as never);
});

afterEach(() => {
  clearFeishuOrdinaryGroupTopicRootsForTests();
  if (originalOpenClawHome === undefined) delete process.env.OPENCLAW_HOME;
  else process.env.OPENCLAW_HOME = originalOpenClawHome;
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function makeBotContext(overrides: Partial<MessageContext> = {}): MessageContext {
  return {
    chatId: 'oc_alerts',
    messageId: 'om_alert',
    senderId: 'ou_scoped_bot',
    senderAppId: 'cli_stable_sender',
    senderIsBot: true,
    chatType: 'group',
    content: 'alert',
    contentType: 'interactive',
    resources: [],
    mentions: [],
    mentionAll: false,
    rawMessage: {} as never,
    rawSender: { sender_id: { open_id: 'ou_scoped_bot' }, sender_type: 'bot' },
    ...overrides,
  };
}

const account: LarkAccount = {
  accountId: 'bill-sentinel',
  enabled: true,
  configured: true,
  appId: 'cli_receiver',
  appSecret: 'secret',
  brand: 'feishu',
  config: {} as FeishuConfig,
};

describe('Bill Sentinel trusted bot gates', () => {
  it('uses exact group values before wildcard and account values', () => {
    expect(
      resolveAllowBotFrom({
        groupConfig: { allowBotFrom: ['cli_exact'] } as never,
        defaultConfig: { allowBotFrom: ['cli_default'] } as never,
        accountFeishuCfg: { allowBotFrom: ['cli_account'] } as never,
      }),
    ).toEqual(['cli_exact']);
    expect(
      resolveAllowBotMessageTypes({
        defaultConfig: { allowBotMessageTypes: ['interactive'] } as never,
        accountFeishuCfg: { allowBotMessageTypes: ['text'] } as never,
      }),
    ).toEqual(['interactive']);
  });

  it('accepts the stable sending app ID without weakening the human mention gate', async () => {
    const config = {
      allowBots: true,
      requireMention: true,
      allowBotFrom: ['cli_stable_sender'],
      allowBotMessageTypes: ['interactive'],
    } as unknown as FeishuConfig;
    const result = await checkMessageGate({
      ctx: makeBotContext(),
      accountFeishuCfg: config,
      account,
      accountScopedCfg: { channels: { feishu: config } } as never,
      log: () => {},
    });
    expect(result.allowed).toBe(true);
  });

  it('rejects a non-allowlisted bot and a disallowed bot message type', async () => {
    const config = {
      allowBots: true,
      allowBotFrom: ['cli_stable_sender'],
      allowBotMessageTypes: ['interactive'],
    } as unknown as FeishuConfig;
    const wrongSender = await checkMessageGate({
      ctx: makeBotContext({ senderAppId: 'cli_other' }),
      accountFeishuCfg: config,
      account,
      accountScopedCfg: { channels: { feishu: config } } as never,
      log: () => {},
    });
    const wrongType = await checkMessageGate({
      ctx: makeBotContext({ contentType: 'text' }),
      accountFeishuCfg: config,
      account,
      accountScopedCfg: { channels: { feishu: config } } as never,
      log: () => {},
    });
    expect(wrongSender).toMatchObject({ allowed: false, reason: 'bot_sender_not_allowed' });
    expect(wrongType).toMatchObject({ allowed: false, reason: 'bot_message_type_not_allowed' });
  });
});

describe('Bill Sentinel ordinary-group topic persistence', () => {
  it('reloads a bounded topic root from the OPENCLAW_HOME journal', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'openclaw-lark-topic-'));
    tempDirectories.push(directory);
    process.env.OPENCLAW_HOME = directory;
    reloadFeishuOrdinaryGroupTopicRootsForTests();

    const scope = { accountId: 'bill-sentinel', chatId: 'oc_group', topicId: 'om_question' };
    rememberFeishuOrdinaryGroupTopicRoot(scope);
    expect(isKnownFeishuOrdinaryGroupTopicRoot(scope)).toBe(true);
    expect(existsSync(path.join(directory, 'state', 'lark-ordinary-group-topic-roots.jsonl'))).toBe(true);

    clearFeishuOrdinaryGroupTopicRootsForTests();
    expect(isKnownFeishuOrdinaryGroupTopicRoot(scope)).toBe(false);
    reloadFeishuOrdinaryGroupTopicRootsForTests();
    expect(isKnownFeishuOrdinaryGroupTopicRoot(scope)).toBe(true);
  });
});
