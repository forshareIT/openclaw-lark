import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearForwardContextStoreForTests,
  getForwardContextPage,
  getForwardContextResource,
  registerForwardContext,
} from '../src/messaging/shared/forward-context-store';
import { resolveFeishuReplyContextConfig, resolveFeishuTopicId } from '../src/messaging/inbound/policy';
import { extractStreamedFeishuError, formatForwardResourceError } from '../src/tools/tat/im/forward-context';

describe('Bill Sentinel bounded forward context', () => {
  beforeEach(() => clearForwardContextStoreForTests());

  it('scopes opaque refs and pages oversized text', () => {
    const registered = registerForwardContext({
      accountId: 'acct',
      chatId: 'chat',
      topicId: 'topic',
      rootMessageId: 'root',
      entries: [
        {
          index: 1,
          messageId: 'm1',
          parentMessageId: 'root',
          depth: 0,
          messageType: 'text',
          content: 'x'.repeat(5000),
          resources: [{ type: 'file', fileKey: 'file-key', fileName: 'report.pdf' }],
        },
      ],
    });

    const denied = getForwardContextPage({
      accountId: 'other',
      chatId: 'chat',
      topicId: 'topic',
      contextRef: registered.contextRef,
    });
    expect(denied).toEqual({ ok: false, error: 'context_ref_not_found_or_expired' });

    const page = getForwardContextPage({
      accountId: 'acct',
      chatId: 'chat',
      topicId: 'topic',
      contextRef: registered.contextRef,
      maxItems: 1,
      maxChars: 1000,
    });
    expect(page.ok).toBe(true);
    expect(page.next_cursor).toBeTypeOf('string');
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(5000);

    const resource = getForwardContextResource({
      accountId: 'acct',
      chatId: 'chat',
      topicId: 'topic',
      contextRef: registered.contextRef,
      entryIndex: 1,
      resourceIndex: 0,
    });
    expect(resource).toMatchObject({
      ok: true,
      messageId: 'm1',
      resource: { type: 'file', fileKey: 'file-key' },
    });
  });

  it('resolves exact group overrides and canonical topic roots', () => {
    expect(
      resolveFeishuReplyContextConfig({
        groupConfig: { replyContext: { maxChars: 3000 } } as never,
        defaultConfig: { replyContext: { maxChars: 4000, maxItems: 9 } } as never,
        accountFeishuCfg: { replyContext: { maxChars: 5000, maxItems: 20 } } as never,
      }),
    ).toMatchObject({ maxChars: 3000, maxItems: 9 });

    expect(
      resolveFeishuTopicId({
        topicReply: true,
        rootId: 'quoted',
        messageId: 'question',
        seedFromMessageId: true,
      }),
    ).toBe('question');
    expect(
      resolveFeishuTopicId({
        topicReply: true,
        rootId: 'topic-root',
        messageId: 'follow-up',
      }),
    ).toBe('topic-root');
  });

  it('decodes streamed 400 Feishu resource errors and classifies merge_forward/cross-chat limitations', async () => {
    const stream234043 = Readable.from([
      Buffer.from(JSON.stringify({ code: 234043, msg: 'Unsupported message type.' }), 'utf8'),
    ]);
    const res234043 = await formatForwardResourceError({
      message: 'Request failed with status code 400',
      response: { status: 400, data: stream234043 },
    });
    expect(res234043).toMatchObject({
      error: 'merge_forward_resource_unsupported',
      feishu_code: 234043,
      feishu_msg: 'Unsupported message type.',
      http_status: 400,
      platform_limitation: true,
      not_missing_app_scope: true,
    });
    expect(String(res234043.guidance)).toContain('而非机器人缺少权限');
    expect(String(res234043.guidance)).toContain('拉入其他群');
    expect(String(res234043.user_hint)).toContain('合并转发记录内部');

    const buf234004 = Buffer.from(JSON.stringify({ code: 234004, msg: 'App not in chat.' }), 'utf8');
    const res234004 = await formatForwardResourceError({
      message: 'Request failed with status code 400',
      response: { status: 400, data: buf234004 },
    });
    expect(res234004).toMatchObject({
      error: 'forward_source_chat_inaccessible',
      feishu_code: 234004,
      platform_limitation: true,
      not_missing_app_scope: true,
    });
    expect(String(res234004.guidance)).toContain('不要提示用户申请权限或将机器人拉入原群');
    expect(String(res234004.user_hint)).toContain('单独转发到当前会话');

    const empty400 = await formatForwardResourceError({
      message: 'Request failed with status code 400',
      response: { status: 400, data: Readable.from([]) },
    });
    expect(empty400).toMatchObject({
      error: 'merge_forward_resource_unavailable',
      http_status: 400,
      platform_limitation: true,
      not_missing_app_scope: true,
    });

    const realOther = await extractStreamedFeishuError({
      message: 'Request failed with status code 400',
      response: {
        status: 400,
        data: Readable.from([JSON.stringify({ code: 234038, msg: 'restricted mode' })]),
      },
    });
    expect(realOther).toEqual({ code: 234038, msg: 'restricted mode', httpStatus: 400 });
  });
});
