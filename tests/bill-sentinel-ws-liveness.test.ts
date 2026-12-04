import { afterEach, describe, expect, it, vi } from 'vitest';

const capturedWsConfigs: Array<Record<string, unknown>> = [];

vi.mock('@larksuiteoapi/node-sdk', async () => {
  const actual = await vi.importActual<typeof import('@larksuiteoapi/node-sdk')>('@larksuiteoapi/node-sdk');
  class FakeWSClient {
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      capturedWsConfigs.push(config);
    }
    handleEventData = vi.fn();
    start = vi.fn();
    close = vi.fn();
  }
  return {
    ...actual,
    WSClient: FakeWSClient,
  };
});

import {
  DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_WS_PING_TIMEOUT_SEC,
  LarkClient,
} from '../src/core/lark-client';
import type { LarkAccount } from '../src/core/types';

function makeAccount(accountId = 'ws-liveness-test'): LarkAccount {
  return {
    accountId,
    enabled: true,
    configured: true,
    appId: 'cli_ws_liveness_test',
    appSecret: 'secret_ws_liveness_test',
    brand: 'feishu',
    config: {},
  } as unknown as LarkAccount;
}

describe('LarkClient WebSocket liveness watchdog & reconnect callbacks', () => {
  afterEach(async () => {
    capturedWsConfigs.length = 0;
    vi.restoreAllMocks();
    await LarkClient.clearCache();
  });

  it('configures wsConfig.pingTimeout, handshakeTimeoutMs, and reconnect lifecycle hooks by default', async () => {
    const client = LarkClient.fromAccount(makeAccount());
    const controller = new AbortController();
    const onReconnecting = vi.fn();
    const onReconnected = vi.fn();
    const onError = vi.fn();

    const startPromise = client.startWS({
      handlers: {},
      autoProbe: false,
      abortSignal: controller.signal,
      onReady: () => controller.abort(),
      onReconnecting,
      onReconnected,
      onError,
    });
    await startPromise;

    expect(capturedWsConfigs).toHaveLength(1);
    const cfg = capturedWsConfigs[0];
    expect(cfg.wsConfig).toEqual({ pingTimeout: DEFAULT_WS_PING_TIMEOUT_SEC });
    expect(cfg.handshakeTimeoutMs).toBe(DEFAULT_WS_HANDSHAKE_TIMEOUT_MS);

    (cfg.onReconnecting as () => void)();
    (cfg.onReconnected as () => void)();
    const boom = new Error('ws failed');
    (cfg.onError as (err: Error) => void)(boom);

    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('respects positive custom pingTimeoutSec and handshakeTimeoutMs overrides', async () => {
    const client = LarkClient.fromAccount(makeAccount('ws-custom-override'));
    const controller = new AbortController();

    await client.startWS({
      handlers: {},
      autoProbe: false,
      abortSignal: controller.signal,
      pingTimeoutSec: 20,
      handshakeTimeoutMs: 25_000,
      onReady: () => controller.abort(),
    });

    expect(capturedWsConfigs).toHaveLength(1);
    expect(capturedWsConfigs[0].wsConfig).toEqual({ pingTimeout: 20 });
    expect(capturedWsConfigs[0].handshakeTimeoutMs).toBe(25_000);
  });
});
