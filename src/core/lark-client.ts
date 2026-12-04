/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Feishu / Lark SDK client management.
 *
 * Provides `LarkClient` — a unified manager for Lark SDK client instances,
 * WebSocket connections, EventDispatcher lifecycle, and bot identity.
 *
 * Consumers obtain instances via factory methods:
 *   - `LarkClient.fromCfg(cfg, accountId)` — resolve account from config
 *   - `LarkClient.fromAccount(account)` — from a pre-resolved account
 *   - `LarkClient.fromCredentials(credentials)` — ephemeral instance (not cached)
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import * as Lark from '@larksuiteoapi/node-sdk';

import { loadRuntimeConfig, type ClawdbotConfig, type PluginRuntime } from './sdk-compat';
import type { MessageDedup } from '../messaging/inbound/dedup';
import { clearUserNameCache } from '../messaging/inbound/user-name-cache-store';
import type { FeishuProbeResult, LarkAccount, LarkBrand } from './types';
import { getLarkAccount } from './accounts';
import { clearChatInfoCache, injectLarkClient } from './chat-info-cache';
import { larkLogger } from './lark-logger';
import { getLarkRuntime, setLarkRuntime } from './runtime-store';
import { getUserAgent } from './version';

const log = larkLogger('core/lark-client');

// ---------------------------------------------------------------------------
// Inject User-Agent into all Feishu SDK requests
// ---------------------------------------------------------------------------

// User-Agent is injected via Lark.defaultHttpInstance request interceptor below
// instead of mutating globalThis (avoids OpenClaw 2026.11 host-patch lint warnings).
// Disable axios auto-proxy to prevent HTTP_PROXY env vars from corrupting request URLs.
// Proxy routing is managed centrally by OpenClaw core's global-agent.
(Lark.defaultHttpInstance.defaults as Record<string, unknown>).proxy = false;
Lark.defaultHttpInstance.interceptors.request.handlers = [];
// Inject User-Agent header into all HTTP requests via interceptor
Lark.defaultHttpInstance.interceptors.request.use(
  (req) => {
    if (req.headers) {
      req.headers['User-Agent'] = getUserAgent();
    }
    return req;
  },
  undefined,
  { synchronous: true },
);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/** Credential set accepted by the ephemeral `fromCredentials` factory. */
export interface LarkClientCredentials {
  accountId?: string;
  appId?: string;
  appSecret?: string;
  brand?: LarkBrand;
}

// ---------------------------------------------------------------------------
// Brand → SDK domain
// ---------------------------------------------------------------------------

const BRAND_TO_DOMAIN: Record<string, Lark.Domain> = {
  feishu: Lark.Domain.Feishu,
  lark: Lark.Domain.Lark,
};

/**
 * Default WebSocket pong watchdog timeout (seconds).
 *
 * When a NAT/IPv6 path silently drops a long-lived Feishu WebSocket without
 * delivering TCP RST/FIN, leaving `wsConfig.pingTimeout` unset lets the
 * connection sit half-open for minutes until OS TCP retries expire — dropping
 * inbound Feishu events in that window. Feishu servers normally reply with a
 * pong frame within ~50ms, so 15s safely tolerates transient jitter while
 * terminating dead sockets fast enough to stay within Feishu's delivery retry
 * window.
 */
export const DEFAULT_WS_PING_TIMEOUT_SEC = 15;

/**
 * Default WebSocket handshake timeout (milliseconds) so reconnect attempts
 * cannot hang indefinitely on wedged DNS/NAT paths.
 */
export const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15_000;

/** Map a `LarkBrand` to the SDK `domain` parameter. */
function resolveBrand(brand: LarkBrand | undefined): Lark.Domain | string {
  return BRAND_TO_DOMAIN[brand ?? 'feishu'] ?? brand!.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// LarkClient
// ---------------------------------------------------------------------------

/** Instance cache keyed by accountId. */
const cache = new Map<string, LarkClient>();

/**
 * Compare two SecretRef-shaped objects by their identity fields.
 * Key-order independent, unlike JSON.stringify.
 */
function secretRefsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return a.source === b.source && a.provider === b.provider && a.id === b.id;
}

/**
 * Compare two credential values that may be strings or SecretRef objects.
 *
 * - Both strings: direct `===`.
 * - Both SecretRef objects: compare `source`, `provider`, `id` explicitly.
 * - Mixed (string vs SecretRef): treat as equal — the platform resolves the
 *   SecretRef at startup (producing the cached string) but `loadConfig()`
 *   returns the raw object on subsequent calls.  Detecting SecretRef identity
 *   changes is not useful here because the platform does not re-resolve
 *   feishu secrets on reload, so a new SecretRef would be equally unusable.
 */
function credentialsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'string' && typeof b === 'string') return false;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return secretRefsEqual(a as Record<string, unknown>, b as Record<string, unknown>);
  }
  // Mixed types: keep the cached instance that holds the working string.
  if ((typeof a === 'string' && b && typeof b === 'object') || (typeof b === 'string' && a && typeof a === 'object')) {
    return true;
  }
  return false;
}

const PROBE_REQUEST_TIMEOUT_MS = 10_000;
const STARTUP_PROBE_RETRY_DELAYS_MS = [500, 1500] as const;
const DEFAULT_ENSURE_BOT_OPEN_ID_COOLDOWN_MS = 10_000;

function normalizeNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class LarkClient {
  readonly account: LarkAccount;

  private _sdk: Lark.Client | null = null;
  private _wsClient: Lark.WSClient | null = null;
  private _botOpenId: string | undefined;
  private _botName: string | undefined;
  private _lastProbeResult: FeishuProbeResult | null = null;
  private _lastProbeAt = 0;
  private _botOpenIdInflight: Promise<string | undefined> | null = null;
  private _lastEnsureFailureAt = 0;

  /** Attached message deduplicator — disposed together with the client. */
  messageDedup: MessageDedup | null = null;

  // ---- Plugin runtime (singleton) ------------------------------------------

  /** Persist the runtime instance for later retrieval (activate 阶段调用一次). */
  static setRuntime(runtime: PluginRuntime): void {
    setLarkRuntime(runtime);
  }

  /** Retrieve the stored runtime instance. Throws if not yet initialised. */
  static get runtime(): PluginRuntime {
    return getLarkRuntime();
  }

  // ---- Global config (singleton) -------------------------------------------
  //
  // Plugin commands receive an account-scoped config (channels.feishu replaced
  // with the merged per-account config, `accounts` map stripped).  Commands
  // that need cross-account visibility (e.g. doctor, diagnose) read the
  // original global config from here.

  private static _globalConfig: ClawdbotConfig | null = null;

  /** Store the original global config (called during monitor startup). */
  static setGlobalConfig(cfg: ClawdbotConfig): void {
    LarkClient._globalConfig = cfg;
  }

  /** Retrieve the stored global config, or `null` if not yet set. */
  static get globalConfig(): ClawdbotConfig | null {
    return LarkClient._globalConfig;
  }

  // --------------------------------------------------------------------------

  private constructor(account: LarkAccount) {
    this.account = account;
  }

  /** Shorthand for `this.account.accountId`. */
  get accountId(): string {
    return this.account.accountId;
  }

  // ---- Static factory / cache ------------------------------------------------

  /** Resolve account from config and return a cached `LarkClient`. */
  static fromCfg(cfg: ClawdbotConfig, accountId?: string): LarkClient {
    return LarkClient.fromAccount(getLarkAccount(cfg, accountId));
  }

  /**
   * Get (or create) a cached `LarkClient` for the given account.
   * If the cached instance has stale credentials it is replaced.
   */
  static fromAccount(account: LarkAccount): LarkClient {
    const existing = cache.get(account.accountId);
    if (
      existing &&
      existing.account.appId === account.appId &&
      credentialsEqual(existing.account.appSecret, account.appSecret)
    ) {
      return existing;
    }
    // Credentials changed — tear down the stale instance before replacing it.
    if (existing) {
      log.info(`credentials changed, disposing stale instance`, { accountId: account.accountId });
      existing.dispose();
    }
    const instance = new LarkClient(account);
    cache.set(account.accountId, instance);
    return instance;
  }

  /**
   * Create an ephemeral `LarkClient` from bare credentials.
   * The instance is **not** added to the global cache — suitable for
   * one-off probe / diagnose calls that should not pollute account state.
   */
  static fromCredentials(credentials: LarkClientCredentials): LarkClient {
    const base = {
      accountId: credentials.accountId ?? 'default',
      enabled: true as const,
      brand: credentials.brand ?? ('feishu' as const),
      config: {} as any,
    };

    const account: LarkAccount =
      credentials.appId && credentials.appSecret
        ? { ...base, configured: true as const, appId: credentials.appId, appSecret: credentials.appSecret }
        : { ...base, configured: false as const, appId: credentials.appId, appSecret: credentials.appSecret };

    return new LarkClient(account);
  }

  /** Look up a cached instance by accountId. */
  static get(accountId: string): LarkClient | null {
    return cache.get(accountId) ?? null;
  }

  /**
   * Dispose one or all cached instances.
   * With `accountId` — dispose that single instance.
   * Without — dispose every cached instance and clear the cache.
   */
  static async clearCache(accountId?: string): Promise<void> {
    if (accountId !== undefined) {
      cache.get(accountId)?.dispose();
      clearUserNameCache(accountId);
      clearChatInfoCache(accountId);
    } else {
      for (const inst of cache.values()) inst.dispose();
      clearUserNameCache();
      clearChatInfoCache();
    }
  }

  // ---- SDK client (lazy) -----------------------------------------------------

  /** Lazily-created Lark SDK client. */
  get sdk(): Lark.Client {
    if (!this._sdk) {
      const { appId, appSecret } = this.requireCredentials();
      this._sdk = new Lark.Client({
        appId,
        appSecret,
        appType: Lark.AppType.SelfBuild,
        domain: resolveBrand(this.account.brand),
      });
    }
    return this._sdk;
  }

  // ---- Bot identity ----------------------------------------------------------

  /**
   * Probe bot identity via `bot/v1/openclaw_bot/ping`, falling back to the
   * official `bot/v3/info` endpoint if ping fails or omits `botID`.
   * Results are cached on the instance for subsequent access via
   * `botOpenId` / `botName`.
   */
  async probe(opts?: { maxAgeMs?: number; needBotInfo?: boolean }): Promise<FeishuProbeResult> {
    const maxAge = opts?.maxAgeMs ?? 0;

    if (maxAge > 0 && this._lastProbeResult && Date.now() - this._lastProbeAt < maxAge) {
      return this._lastProbeResult;
    }

    if (!this.account.appId || !this.account.appSecret) {
      return { ok: false, error: 'missing credentials (appId, appSecret)' };
    }

    const needBotInfo = opts?.needBotInfo ?? true;
    let pingOk = false;
    let pingError: string | undefined;
    let resolvedBotOpenId: string | undefined;
    let resolvedBotName: string | undefined;

    try {
      const res = await (this.sdk as any).request({
        method: 'POST',
        url: '/open-apis/bot/v1/openclaw_bot/ping',
        data: { needBotInfo },
        timeout: PROBE_REQUEST_TIMEOUT_MS,
      });

      if (res?.code === 0) {
        pingOk = true;
        const botInfo = res.data?.pingBotInfo;
        resolvedBotOpenId = normalizeNonEmptyString(botInfo?.botID);
        resolvedBotName = normalizeNonEmptyString(botInfo?.botName);
      } else {
        pingError = `API error: ${res?.msg || `code ${res?.code}`}`;
      }
    } catch (err) {
      pingError = err instanceof Error ? err.message : String(err);
    }

    let usedFallback = false;
    let fallbackError: string | undefined;
    if (!pingOk || (needBotInfo && !resolvedBotOpenId)) {
      const fallback = await this.probeViaBotInfo();
      if (fallback.ok) {
        usedFallback = true;
        resolvedBotOpenId = fallback.botOpenId ?? resolvedBotOpenId;
        resolvedBotName = fallback.botName ?? resolvedBotName;
      } else {
        fallbackError = fallback.error;
      }
    }

    if (resolvedBotOpenId) {
      this._botOpenId = resolvedBotOpenId;
    }
    if (resolvedBotName) {
      this._botName = resolvedBotName;
    }

    if (pingOk || usedFallback) {
      if (usedFallback && !pingOk) {
        log.warn(`bot probe ping failed (${pingError}); recovered bot identity via bot/v3/info`, {
          accountId: this.accountId,
          botOpenId: this._botOpenId,
          botName: this._botName,
        });
      }
      const result: FeishuProbeResult = {
        ok: true,
        appId: this.account.appId,
        botName: this._botName,
        botOpenId: this._botOpenId,
      };
      this._lastProbeResult = result;
      this._lastProbeAt = Date.now();
      return result;
    }

    const combinedError =
      pingError && fallbackError
        ? `${pingError}; fallback: ${fallbackError}`
        : (pingError ?? fallbackError ?? 'probe failed');
    log.warn(`bot identity probe failed: ${combinedError}`, {
      accountId: this.accountId,
    });
    const result: FeishuProbeResult = {
      ok: false,
      appId: this.account.appId,
      error: combinedError,
    };
    this._lastProbeResult = result;
    this._lastProbeAt = Date.now();
    return result;
  }

  /**
   * Ensure `botOpenId` is populated. Returns immediately when cached;
   * otherwise runs a coalesced, cooldown-throttled `probe()` so a transient
   * startup outage self-heals on the next inbound event instead of leaving
   * group `@bot` mention detection permanently broken.
   */
  async ensureBotOpenId(opts?: { cooldownMs?: number }): Promise<string | undefined> {
    if (this._botOpenId) {
      return this._botOpenId;
    }
    if (this._botOpenIdInflight) {
      return this._botOpenIdInflight;
    }

    const cooldownMs = opts?.cooldownMs ?? DEFAULT_ENSURE_BOT_OPEN_ID_COOLDOWN_MS;
    if (cooldownMs > 0 && this._lastEnsureFailureAt > 0 && Date.now() - this._lastEnsureFailureAt < cooldownMs) {
      return undefined;
    }

    const inflight = (async () => {
      try {
        const result = await this.probe({ needBotInfo: true });
        if (this._botOpenId) {
          this._lastEnsureFailureAt = 0;
          log.info(`lazily recovered bot open_id: ${this._botOpenId}`, {
            accountId: this.accountId,
            botName: this._botName,
          });
          return this._botOpenId;
        }
        this._lastEnsureFailureAt = Date.now();
        log.warn(`lazy bot open_id recovery failed: ${result.error ?? 'empty botOpenId'}`, {
          accountId: this.accountId,
        });
        return undefined;
      } catch (err) {
        this._lastEnsureFailureAt = Date.now();
        log.warn(`lazy bot open_id recovery threw: ${err instanceof Error ? err.message : String(err)}`, {
          accountId: this.accountId,
        });
        return undefined;
      } finally {
        if (this._botOpenIdInflight === inflight) {
          this._botOpenIdInflight = null;
        }
      }
    })();

    this._botOpenIdInflight = inflight;
    return inflight;
  }

  /** Cached bot open_id (available after `probe()` or `startWS()`). */
  get botOpenId(): string | undefined {
    return this._botOpenId;
  }

  /** Cached bot name (available after `probe()` or `startWS()`). */
  get botName(): string | undefined {
    return this._botName;
  }

  // ---- WebSocket lifecycle ---------------------------------------------------

  /**
   * Start WebSocket event monitoring.
   *
   * Flow: probe bot identity (with startup retry + fallback) → EventDispatcher
   * → WSClient → onReady → start.
   * The returned Promise resolves when `abortSignal` fires.
   */
  async startWS(opts: {
    handlers: Record<string, (data: unknown) => Promise<void>>;
    abortSignal?: AbortSignal;
    autoProbe?: boolean;
    startupProbeRetryDelaysMs?: readonly number[];
    onReady?: () => void;
    onReconnecting?: () => void;
    onReconnected?: () => void;
    onError?: (err: Error) => void;
    pingTimeoutSec?: number;
    handshakeTimeoutMs?: number;
  }): Promise<void> {
    const {
      handlers,
      abortSignal,
      autoProbe = true,
      startupProbeRetryDelaysMs,
      onReady,
      onReconnecting,
      onReconnected,
      onError,
      pingTimeoutSec,
      handshakeTimeoutMs,
    } = opts;

    if (autoProbe) {
      await this.probeStartupIdentity(abortSignal, startupProbeRetryDelaysMs);
    }

    if (abortSignal?.aborted) {
      return;
    }

    const dispatcher = new Lark.EventDispatcher({
      encryptKey: this.account.encryptKey ?? '',
      verificationToken: this.account.verificationToken ?? '',
    });
    dispatcher.register(handlers as any);

    const { appId, appSecret } = this.requireCredentials();
    // Close any existing WSClient before creating a new one to prevent
    // orphaned connections when startWS is called multiple times.
    if (this._wsClient) {
      log.warn(`closing previous WSClient before reconnect`, { accountId: this.accountId });
      try {
        this._wsClient.close({ force: true });
      } catch {
        // Ignore — the old client may already be torn down.
      }
      this._wsClient = null;
    }

    const effectivePingTimeoutSec =
      typeof pingTimeoutSec === 'number' && Number.isFinite(pingTimeoutSec) && pingTimeoutSec > 0
        ? pingTimeoutSec
        : DEFAULT_WS_PING_TIMEOUT_SEC;
    const effectiveHandshakeTimeoutMs =
      typeof handshakeTimeoutMs === 'number' && Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0
        ? handshakeTimeoutMs
        : DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;

    this._wsClient = new Lark.WSClient({
      appId,
      appSecret,
      domain: resolveBrand(this.account.brand),
      loggerLevel: Lark.LoggerLevel.info,
      handshakeTimeoutMs: effectiveHandshakeTimeoutMs,
      wsConfig: {
        pingTimeout: effectivePingTimeoutSec,
      },
      onReconnecting: () => {
        log.warn(`WebSocket reconnecting`, { accountId: this.accountId });
        onReconnecting?.();
      },
      onReconnected: () => {
        log.info(`WebSocket reconnected`, { accountId: this.accountId });
        onReconnected?.();
      },
      onError: (err: Error) => {
        log.error(`WebSocket fatal error: ${err?.message ?? String(err)}`, { accountId: this.accountId });
        onError?.(err);
      },
    });

    // SDK 的 handleEventData 只处理 type="event"，card action 回调是 type="card" 会被丢弃。
    // 打 patch 将 "card" 类型消息改成 "event" 后交给原 handler，让 EventDispatcher 正常路由。
    const wsClientAny = this._wsClient as any;
    const origHandleEventData = wsClientAny.handleEventData.bind(wsClientAny);
    wsClientAny.handleEventData = (data: any) => {
      const msgType = data.headers?.find?.((h: any) => h.key === 'type')?.value;
      if (msgType === 'card') {
        const patchedData = {
          ...data,
          headers: data.headers.map((h: any) => (h.key === 'type' ? { ...h, value: 'event' } : h)),
        };
        return origHandleEventData(patchedData);
      }
      return origHandleEventData(data);
    };

    onReady?.();
    await this.waitForAbort(dispatcher, abortSignal);
  }

  /** Whether a WebSocket client is currently active. */
  get wsConnected(): boolean {
    return this._wsClient != null;
  }

  /** Disconnect WebSocket but keep instance in cache. */
  disconnect(): void {
    if (this._wsClient) {
      log.info(`disconnecting WebSocket`, { accountId: this.accountId });
      try {
        this._wsClient.close({ force: true });
      } catch {
        // Ignore errors during close — the client may already be torn down.
      }
    }
    this._wsClient = null;
    if (this.messageDedup) {
      log.info(`disposing message dedup`, { accountId: this.accountId, size: this.messageDedup.size });
      this.messageDedup.dispose();
      this.messageDedup = null;
    }
  }

  /** Disconnect + remove from cache. */
  dispose(): void {
    this.disconnect();
    this._botOpenIdInflight = null;
    this._lastEnsureFailureAt = 0;
    cache.delete(this.accountId);
  }

  // ---- Private helpers -------------------------------------------------------

  /** Fallback bot identity probe via official `GET /open-apis/bot/v3/info`. */
  private async probeViaBotInfo(): Promise<{
    ok: boolean;
    botOpenId?: string;
    botName?: string;
    error?: string;
  }> {
    try {
      const res = await (this.sdk as any).request({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
        timeout: PROBE_REQUEST_TIMEOUT_MS,
      });
      if (res?.code !== 0) {
        return {
          ok: false,
          error: `bot/v3/info API error: ${res?.msg || `code ${res?.code}`}`,
        };
      }
      const bot = res?.bot ?? res?.data?.bot;
      const botOpenId = normalizeNonEmptyString(bot?.open_id);
      const botName = normalizeNonEmptyString(bot?.app_name);
      if (!botOpenId) {
        return {
          ok: false,
          botName,
          error: 'bot/v3/info returned empty bot.open_id',
        };
      }
      return { ok: true, botOpenId, botName };
    } catch (err) {
      return {
        ok: false,
        error: `bot/v3/info error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Startup bot identity probe with bounded retries so transient TLS/network
   * glitches at process boot do not leave `botOpenId` undefined.
   */
  private async probeStartupIdentity(
    abortSignal?: AbortSignal,
    retryDelaysMs: readonly number[] = STARTUP_PROBE_RETRY_DELAYS_MS,
  ): Promise<void> {
    const maxAttempts = retryDelaysMs.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (abortSignal?.aborted) return;
      const result = await this.probe({ needBotInfo: true });
      if (this._botOpenId) {
        log.info(`startup bot open_id resolved: ${this._botOpenId}`, {
          accountId: this.accountId,
          botName: this._botName,
          attempt,
        });
        return;
      }
      if (attempt < maxAttempts) {
        const delayMs = retryDelaysMs[attempt - 1] ?? 0;
        log.warn(
          `startup bot identity probe attempt ${attempt}/${maxAttempts} did not resolve botOpenId (${result.error ?? 'empty botOpenId'}); retrying in ${delayMs}ms`,
          { accountId: this.accountId },
        );
        await sleepWithAbort(delayMs, abortSignal);
      } else {
        log.warn(
          `startup bot identity probe failed after ${maxAttempts} attempts (${result.error ?? 'empty botOpenId'}); will lazily recover botOpenId on inbound events`,
          { accountId: this.accountId },
        );
      }
    }
  }

  /** Assert credentials exist or throw. */
  private requireCredentials(): { appId: string; appSecret: string } {
    const appId = this.account.appId;
    const appSecret = this.account.appSecret;
    if (!appId || !appSecret) {
      throw new Error(`LarkClient[${this.accountId}]: appId and appSecret are required`);
    }
    return { appId, appSecret };
  }

  /**
   * Start the WSClient and return a promise that resolves when the
   * abort signal fires (or immediately if already aborted).
   */
  private waitForAbort(dispatcher: Lark.EventDispatcher, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        this.disconnect();
        return resolve();
      }

      signal?.addEventListener(
        'abort',
        () => {
          this.disconnect();
          resolve();
        },
        { once: true },
      );

      try {
        void this._wsClient!.start({ eventDispatcher: dispatcher });
      } catch (err) {
        this.disconnect();
        reject(err);
      }
    });
  }
}

// Inject LarkClient reference into chat-info-cache to break the circular
// dependency (chat-info-cache needs LarkClient.fromCfg but lark-client
// imports clearChatInfoCache from chat-info-cache).
injectLarkClient(LarkClient);

// ---------------------------------------------------------------------------
// Config resolution helper
// ---------------------------------------------------------------------------

/**
 * Returns the best available config for account resolution.
 *
 * Priority: live config (has `channels.feishu`) > fallback (has
 * `channels.feishu`) > live config (last resort).
 *
 * The `config` object captured in tool-registration closures may be stale
 * after a hot-reload, so we prefer the live config from
 * `LarkClient.runtime.config.loadConfig()`.  However, `loadConfig()` may
 * return `{}` when the runtime config snapshot has been cleared (e.g. in
 * isolated cron sessions), so we fall back to the closure-captured config
 * when the live result lacks Feishu credentials.
 *
 * @param fallback - Config to use when the runtime is not yet initialised
 *   or when `loadConfig()` returns an incomplete config.
 */
export function getResolvedConfig(fallback: ClawdbotConfig): ClawdbotConfig {
  try {
    const live = loadRuntimeConfig(LarkClient.runtime) as ClawdbotConfig;
    // loadConfig() may return {} (empty config) when runtimeConfigSnapshot
    // has been cleared (e.g. after writeConfigFile, secrets teardown, or
    // concurrent cron race conditions in isolated sessions).  In that case
    // the closure-captured fallback still holds a valid resolved config.
    if (live?.channels?.feishu) return live;
    if (fallback?.channels?.feishu) {
      log.debug(`loadConfig() returned config without channels.feishu, using fallback`);
      return fallback;
    }
    return live;
  } catch {
    // runtime not yet initialised — fall back to passed config
    return fallback;
  }
}
