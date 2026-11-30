import { describe, expect, it, vi } from 'vitest';
import { buildInboundPayload } from '../src/messaging/inbound/dispatch-builders';
import type { DispatchContext } from '../src/messaging/inbound/dispatch-context';

function makeDispatchContext(params: {
  isControlCommand: boolean;
  commandAuthorized?: boolean;
}): { dc: DispatchContext; finalizeMock: ReturnType<typeof vi.fn> } {
  const finalizeMock = vi.fn((payload: Record<string, unknown>) => payload);
  const dc = {
    ctx: {
      chatId: 'oc_dm_1',
      messageId: 'om_1',
      senderId: 'ou_user_1',
      senderName: '宝光',
      content: '',
      chatType: 'p2p',
      mentions: [],
      resources: [],
      contentType: 'text',
      mentionAll: false,
      createTime: 1796056000000,
    },
    accountScopedCfg: { channels: { feishu: {} } },
    account: { accountId: 'bill-sentinel', enabled: true, brand: 'feishu', config: {} },
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    log: vi.fn(),
    error: vi.fn(),
    core: {
      channel: {
        commands: {
          isControlCommandMessage: vi.fn(() => params.isControlCommand),
        },
        reply: {
          finalizeInboundContext: finalizeMock,
        },
      },
    },
    isGroup: false,
    isThread: false,
    feishuFrom: 'feishu:ou_user_1',
    feishuTo: 'user:ou_user_1',
    envelopeFrom: 'ou_user_1',
    envelopeOptions: {},
    commandAuthorized: params.commandAuthorized ?? true,
    route: {
      sessionKey: 'agent:bill-sentinel:feishu:bill-sentinel:direct:ou_user_1',
      agentId: 'bill-sentinel',
      channel: 'feishu',
      accountId: 'bill-sentinel',
    },
  } as unknown as DispatchContext;
  return { dc, finalizeMock };
}

describe('buildInboundPayload CommandSource classification for OpenClaw >=2026.11', () => {
  it.each(['/btw 你用的模型叫什么', '/steer 你在干什么', '/status', '/stop', '  /btw 空格前缀'])(
    'sets CommandSource="text" for recognized slash control command %s',
    (commandBody) => {
      const { dc, finalizeMock } = makeDispatchContext({ isControlCommand: true, commandAuthorized: true });
      buildInboundPayload(dc, {
        body: commandBody,
        bodyForAgent: commandBody,
        rawBody: commandBody,
        commandBody,
        senderName: '宝光',
        senderId: 'ou_user_1',
        messageSid: 'om_cmd_1',
        wasMentioned: false,
      });

      expect(finalizeMock).toHaveBeenCalledOnce();
      const arg = finalizeMock.mock.calls[0][0];
      expect(arg.CommandSource).toBe('text');
      expect(arg.CommandAuthorized).toBe(true);
      expect(arg.CommandBody).toBe(commandBody);
    },
  );

  it('preserves CommandAuthorized=false while still marking CommandSource="text" for unauthorized slash commands', () => {
    const { dc, finalizeMock } = makeDispatchContext({ isControlCommand: true, commandAuthorized: false });
    buildInboundPayload(dc, {
      body: '/btw 越权查询',
      bodyForAgent: '/btw 越权查询',
      rawBody: '/btw 越权查询',
      commandBody: '/btw 越权查询',
      senderName: 'Guest',
      senderId: 'ou_guest',
      messageSid: 'om_cmd_2',
      wasMentioned: false,
    });

    const arg = finalizeMock.mock.calls[0][0];
    expect(arg.CommandSource).toBe('text');
    expect(arg.CommandAuthorized).toBe(false);
  });

  it('omits CommandSource for leading-slash non-commands like file paths', () => {
    const { dc, finalizeMock } = makeDispatchContext({ isControlCommand: false, commandAuthorized: true });
    const body = '/opt/tiger/app/ops/foo.py 这个文件报错了';
    buildInboundPayload(dc, {
      body,
      bodyForAgent: body,
      rawBody: body,
      commandBody: body,
      senderName: '宝光',
      senderId: 'ou_user_1',
      messageSid: 'om_path_1',
      wasMentioned: false,
    });

    const arg = finalizeMock.mock.calls[0][0];
    expect(arg.CommandSource).toBeUndefined();
  });

  it('omits CommandSource for plain-text abort words without leading slash and normal text', () => {
    for (const [body, isControl] of [
      ['stop', true],
      ['请帮我查一下账单', false],
    ] as const) {
      const { dc, finalizeMock } = makeDispatchContext({ isControlCommand: isControl, commandAuthorized: true });
      buildInboundPayload(dc, {
        body,
        bodyForAgent: body,
        rawBody: body,
        commandBody: body,
        senderName: '宝光',
        senderId: 'ou_user_1',
        messageSid: 'om_plain_1',
        wasMentioned: false,
      });

      const arg = finalizeMock.mock.calls[0][0];
      expect(arg.CommandSource).toBeUndefined();
    }
  });
});
