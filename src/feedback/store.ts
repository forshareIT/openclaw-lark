// @ts-nocheck
export type FeedbackSignal = 'helpful' | 'resolved' | 'needs_improvement' | 'thumbsup' | 'thumbsdown' | 'done';
export type FeedbackContentMode = 'none' | 'preview' | 'full';
export type FeedbackIdentityDisplay = 'none' | 'positive-only' | 'all';
export interface ResolvedFeedbackConfig {
  enabled: boolean;
  portal?: any;
  reasonCatalog?: any;
  storage: {
    path: string;
    cleanupEnabled?: boolean;
    retentionDays: number;
    contentRetentionDays: number;
    contentMode: FeedbackContentMode;
    maxPromptChars: number;
    maxAnswerChars: number;
  };
  dashboard: { enabled: boolean; path: string };
  reactions: { enabled: boolean; signalMap: Readonly<Record<string, FeedbackSignal>> };
  identity: { display: FeedbackIdentityDisplay; maxVisibleNames: number; retentionDays: number };
  card: { refresh: boolean };
}
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as reason_catalog_1 from './reason-catalog.js';
import * as portal_settings_1 from './portal-settings.js';

/**
 * Durable, channel-owned feedback storage.
 *
 * The store intentionally lives in a dedicated SQLite database rather than
 * adding plugin tables to OpenClaw's host-managed state database. This keeps
 * plugin upgrades and rollbacks independent from feedback retention.
 */


const SCHEMA_VERSION = 1;
const DEFAULT_DATABASE_RELATIVE_PATH = "feedback/openclaw-lark-feedback.sqlite";
const DEFAULT_DASHBOARD_PATH = "/plugins/openclaw-lark/feedback";
const DEFAULT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PROFILE_RETENTION_DAYS = 30;
const VALID_TURN_STATUSES = new Set(["active", "completed", "failed", "aborted", "no_reply"]);
const VALID_SOURCES = new Set(["card", "reaction", "admin"]);
const VALID_OPERATIONS = new Set(["set", "clear"]);
const VALID_SIGNALS = new Set([
    "helpful",
    "resolved",
    "needs_improvement",
    "thumbsup",
    "thumbsdown",
    "done",
]);
const VALID_REASONS = new Set([
    "accuracy",
    "incomplete",
    "no_evidence",
    "off_topic",
    "unclear",
    "other",
]);
const VALID_CONTENT_MODES = new Set(["none", "preview", "full"]);
const VALID_IDENTITY_DISPLAYS = new Set(["none", "positive-only", "all"]);
const SIGNAL_SCORES = Object.freeze({
    helpful: 1,
    resolved: 1,
    needs_improvement: -1,
    thumbsup: 1,
    thumbsdown: -1,
    done: 1,
});
const DEFAULT_REACTION_MAP = Object.freeze({
    THUMBSUP: "helpful",
    THUMBSDOWN: "needs_improvement",
    DONE: "resolved",
});
const STORE_CACHE = new Map();

/**
 * Derive the effective feedback state from the append-only v1 event log.
 *
 * The projection deliberately remains a query-time CTE instead of a new
 * current-state table. That keeps the SQLite user_version at 1, so a v7
 * plugin can reopen the database after a rollback. Within one source, every
 * actor has exactly one current selection across helpful, resolved, and
 * needs_improvement. Across sources, an explicit card selection takes
 * precedence over a supplementary native reaction. Admin events remain
 * available for auditing but never contribute to user satisfaction.
 */
function effectiveFeedbackCtes(filteredTurnsTable = "filtered_turns") {
    return `
        canonical_feedback_events AS (
            SELECT
                e.*,
                CASE
                    WHEN e.signal IN ('helpful', 'thumbsup') THEN 'helpful'
                    WHEN e.signal IN ('needs_improvement', 'thumbsdown') THEN 'needs_improvement'
                    WHEN e.signal IN ('resolved', 'done') THEN 'resolved'
                END AS canonical_signal,
                'selection' AS dimension
            FROM feedback_events e
            JOIN ${filteredTurnsTable} ft_scope ON ft_scope.turn_id = e.turn_id
            WHERE e.source IN ('card', 'reaction')
        ),
        ranked_signal_events AS (
            SELECT cfe.*,
                   ROW_NUMBER() OVER (
                       PARTITION BY
                           cfe.turn_id, cfe.actor_hash, cfe.source, cfe.canonical_signal
                       ORDER BY
                           cfe.occurred_at_ms DESC,
                           cfe.ingested_at_ms DESC,
                           cfe.event_id DESC
                   ) AS signal_event_rank
            FROM canonical_feedback_events cfe
            WHERE cfe.canonical_signal IS NOT NULL
        ),
        active_signal_feedback AS (
            SELECT * FROM ranked_signal_events
            WHERE signal_event_rank = 1 AND operation = 'set'
        ),
        ranked_source_feedback AS (
            SELECT asf.*,
                   ROW_NUMBER() OVER (
                       PARTITION BY
                           asf.turn_id, asf.actor_hash, asf.source
                       ORDER BY
                           asf.occurred_at_ms DESC,
                           asf.ingested_at_ms DESC,
                           asf.event_id DESC
                   ) AS selection_rank
            FROM active_signal_feedback asf
        ),
        source_feedback AS (
            SELECT * FROM ranked_source_feedback
            WHERE selection_rank = 1
        ),
        ranked_effective_feedback AS (
            SELECT sf.*,
                   ROW_NUMBER() OVER (
                       PARTITION BY sf.turn_id, sf.actor_hash
                       ORDER BY
                           CASE sf.source WHEN 'card' THEN 0 ELSE 1 END,
                           sf.occurred_at_ms DESC,
                           sf.ingested_at_ms DESC,
                           sf.event_id DESC
                   ) AS source_rank
            FROM source_feedback sf
        ),
        effective_feedback AS (
            SELECT * FROM ranked_effective_feedback WHERE source_rank = 1
        )
    `;
}

class FeedbackStoreError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "FeedbackStoreError";
        this.code = code;
    }
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampInteger(value, fallback, min, max) {
    if (!Number.isFinite(Number(value)))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(Number(value))));
}

function normalizeDashboardPath(value) {
    const candidate = typeof value === "string" && value.trim()
        ? value.trim()
        : DEFAULT_DASHBOARD_PATH;
    if (!candidate.startsWith("/") || candidate.includes("..") || candidate.includes("?") || candidate.includes("#")) {
        return DEFAULT_DASHBOARD_PATH;
    }
    return candidate.length > 1 ? candidate.replace(/\/+$/, "") : candidate;
}

function normalizeStoragePath(value) {
    const candidate = typeof value === "string" && value.trim()
        ? value.trim()
        : DEFAULT_DATABASE_RELATIVE_PATH;
    if (path.isAbsolute(candidate))
        return path.normalize(candidate);
    const normalized = path.normalize(candidate);
    if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
        return DEFAULT_DATABASE_RELATIVE_PATH;
    }
    return normalized;
}

function mergeFeedbackConfig(base, override) {
    const normalizedBase = isObject(base) ? base : {};
    const normalizedOverride = isObject(override) ? override : {};
    return {
        ...normalizedBase,
        ...normalizedOverride,
        storage: {
            ...(isObject(normalizedBase.storage) ? normalizedBase.storage : {}),
            ...(isObject(normalizedOverride.storage) ? normalizedOverride.storage : {}),
        },
        dashboard: {
            ...(isObject(normalizedBase.dashboard) ? normalizedBase.dashboard : {}),
            ...(isObject(normalizedOverride.dashboard) ? normalizedOverride.dashboard : {}),
        },
        reactions: {
            ...(isObject(normalizedBase.reactions) ? normalizedBase.reactions : {}),
            ...(isObject(normalizedOverride.reactions) ? normalizedOverride.reactions : {}),
        },
        identity: {
            ...(isObject(normalizedBase.identity) ? normalizedBase.identity : {}),
            ...(isObject(normalizedOverride.identity) ? normalizedOverride.identity : {}),
        },
        card: {
            ...(isObject(normalizedBase.card) ? normalizedBase.card : {}),
            ...(isObject(normalizedOverride.card) ? normalizedOverride.card : {}),
        },
    };
}

/**
 * The first feedback config shipped with flat fields. Keep those aliases at
 * the normalization boundary while allowing the structured form to grow
 * without duplicating branches throughout the runtime. Within one layer the
 * structured value wins. Canonicalizing each layer before merging also keeps
 * account-scoped behavioral overrides correct; storage/dashboard remain
 * channel-global in resolveFeedbackConfig's v1 aggregation boundary.
 */
function canonicalizeFeedbackConfigLayer(value) {
    const raw = value === true ? { enabled: true } : isObject(value) ? value : {};
    const storageAliases = {};
    if (raw.databasePath !== undefined)
        storageAliases.path = raw.databasePath;
    if (raw.retentionDays !== undefined)
        storageAliases.retentionDays = raw.retentionDays;
    if (raw.cleanupEnabled !== undefined)
        storageAliases.cleanupEnabled = raw.cleanupEnabled;
    if (raw.contentMode !== undefined)
        storageAliases.contentMode = raw.contentMode;
    if (raw.promptPreviewChars !== undefined)
        storageAliases.maxPromptChars = raw.promptPreviewChars;
    if (raw.answerPreviewChars !== undefined)
        storageAliases.maxAnswerChars = raw.answerPreviewChars;
    const reactionAliases = {};
    if (raw.nativeReactions !== undefined)
        reactionAliases.enabled = raw.nativeReactions;
    const identityAliases = {};
    if (raw.identityDisplay !== undefined)
        identityAliases.display = raw.identityDisplay;
    if (raw.maxVisibleNames !== undefined)
        identityAliases.maxVisibleNames = raw.maxVisibleNames;
    if (raw.identityRetentionDays !== undefined)
        identityAliases.retentionDays = raw.identityRetentionDays;
    const cardAliases = {};
    if (raw.cardRefresh !== undefined)
        cardAliases.refresh = raw.cardRefresh;
    return {
        ...raw,
        storage: {
            ...storageAliases,
            ...(isObject(raw.storage) ? raw.storage : {}),
        },
        reactions: {
            ...reactionAliases,
            ...(isObject(raw.reactions) ? raw.reactions : {}),
        },
        identity: {
            ...identityAliases,
            ...(isObject(raw.identity) ? raw.identity : {}),
        },
        card: {
            ...cardAliases,
            ...(isObject(raw.card) ? raw.card : {}),
        },
    };
}

function finalizeFeedbackConfig(merged) {
    const storage = isObject(merged.storage) ? merged.storage : {};
    const dashboard = isObject(merged.dashboard) ? merged.dashboard : {};
    const reactions = isObject(merged.reactions) ? merged.reactions : {};
    const identity = isObject(merged.identity) ? merged.identity : {};
    const card = isObject(merged.card) ? merged.card : {};
    const reasonCatalog = reason_catalog_1.resolveReasonCatalog(merged.reasonCatalog);
    const normalizedPortal = portal_settings_1.normalizePortalSettings(merged.portal);
    const portal = Object.freeze({ ...normalizedPortal, reasonCatalog, entryStoragePath: normalizeStoragePath(storage.path ?? storage.databasePath) });
    const identityDisplay = identity.display === "off" ? "none" : identity.display;
    const contentMode = VALID_CONTENT_MODES.has(storage.contentMode)
        ? storage.contentMode
        : "preview";
    const retentionDays = clampInteger(storage.retentionDays, 400, 1, 3650);
    const configuredReactionMap = isObject(reactions.signalMap) ? reactions.signalMap : {};
    const reactionSignalMap = {};
    for (const [emoji, signal] of Object.entries({
        ...DEFAULT_REACTION_MAP,
        ...configuredReactionMap,
    })) {
        const normalizedEmoji = String(emoji).trim().toUpperCase();
        const normalizedSignal = String(signal).trim().toLowerCase();
        if (normalizedEmoji && VALID_SIGNALS.has(normalizedSignal)) {
            reactionSignalMap[normalizedEmoji] = normalizedSignal;
        }
    }
    return Object.freeze({
        enabled: merged.enabled === true,
        portal,
        reasonCatalog,
        storage: Object.freeze({
            path: normalizeStoragePath(storage.path ?? storage.databasePath),
            cleanupEnabled: storage.cleanupEnabled === true,
            retentionDays,
            contentRetentionDays: clampInteger(
                storage.contentRetentionDays,
                retentionDays,
                1,
                3650,
            ),
            contentMode,
            maxPromptChars: clampInteger(storage.maxPromptChars, 2000, 0, 100000),
            maxAnswerChars: clampInteger(storage.maxAnswerChars, 4000, 0, 200000),
        }),
        dashboard: Object.freeze({
            enabled: dashboard.enabled === true,
            path: normalizeDashboardPath(dashboard.path ?? dashboard.basePath),
        }),
        reactions: Object.freeze({
            enabled: reactions.enabled === true,
            signalMap: Object.freeze(reactionSignalMap),
        }),
        identity: Object.freeze({
            display: VALID_IDENTITY_DISPLAYS.has(identityDisplay)
                ? identityDisplay
                : portal.enabled ? "all" : "positive-only",
            maxVisibleNames: clampInteger(identity.maxVisibleNames, 2, 0, 10),
            retentionDays: clampInteger(
                identity.retentionDays,
                DEFAULT_PROFILE_RETENTION_DAYS,
                1,
                3650,
            ),
        }),
        card: Object.freeze({
            refresh: card.refresh !== false,
        }),
    });
}

function normalizeProvidedFeedbackConfig(value) {
    return finalizeFeedbackConfig(canonicalizeFeedbackConfigLayer(value));
}

/**
 * Resolve the generic channel feedback configuration with an optional
 * per-account override. The function returns only normalized, non-secret
 * operational fields.
 */
function resolveFeedbackConfig(cfg, accountId) {
    const channel = isObject(cfg?.channels?.feishu) ? cfg.channels.feishu : {};
    const account = accountId && isObject(channel.accounts?.[accountId])
        ? channel.accounts[accountId]
        : {};
    const rawBase = canonicalizeFeedbackConfigLayer(channel.feedback);
    const rawAccount = canonicalizeFeedbackConfigLayer(account.feedback);
    const globalConfig = mergeFeedbackConfig(rawBase, {});
    const accountConfig = mergeFeedbackConfig(rawBase, rawAccount);
    // One channel-global database is the v1 aggregation boundary. Accounts
    // may independently enable controls/reactions, but cannot silently split
    // retention or dashboard data into stores the single dashboard would miss.
    accountConfig.storage = globalConfig.storage;
    accountConfig.dashboard = globalConfig.dashboard;
    accountConfig.portal = globalConfig.enabled === true ? globalConfig.portal : undefined;
    accountConfig.reasonCatalog = globalConfig.reasonCatalog;
    return finalizeFeedbackConfig(accountConfig);
}

function requireString(value, field, maxLength = 1024) {
    if (typeof value !== "string" || !value.trim()) {
        throw new FeedbackStoreError("invalid_argument", `${field} is required`);
    }
    const normalized = value.trim();
    if (normalized.length > maxLength) {
        throw new FeedbackStoreError("invalid_argument", `${field} is too long`);
    }
    return normalized;
}

function optionalString(value, maxLength = 4096) {
    if (value === undefined || value === null)
        return null;
    const normalized = String(value).trim();
    if (!normalized)
        return null;
    return normalized.slice(0, maxLength);
}

function normalizeTimestamp(value, fallback = Date.now()) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0)
        return Math.trunc(fallback);
    return Math.trunc(numeric);
}

function normalizeTurnId(value) {
    const turnId = requireString(value, "turnId", 128);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(turnId)) {
        throw new FeedbackStoreError("invalid_argument", "turnId must be a UUID");
    }
    return turnId.toLowerCase();
}

function normalizeStatus(value, fallback = "active") {
    const requested = value == null ? fallback : String(value).trim().toLowerCase();
    const status = requested === "pending" ? "active" : requested;
    if (!VALID_TURN_STATUSES.has(status)) {
        throw new FeedbackStoreError("invalid_argument", "invalid turn status");
    }
    return status;
}

function normalizeSignal(value) {
    const signal = requireString(value, "signal", 64).toLowerCase();
    if (!VALID_SIGNALS.has(signal)) {
        throw new FeedbackStoreError("invalid_argument", "invalid feedback signal");
    }
    return signal;
}

function normalizeReason(value, signal, source, allowUnspecified = false) {
    if (value === undefined || value === null || String(value).trim() === "") {
        if (signal === "needs_improvement" && source === "card" && !allowUnspecified) {
            throw new FeedbackStoreError("invalid_argument", "needs_improvement card feedback requires a reason");
        }
        return null;
    }
    const reason = String(value).trim().toLowerCase();
    if (!VALID_REASONS.has(reason) || signal !== "needs_improvement") {
        throw new FeedbackStoreError("invalid_argument", "invalid feedback reason");
    }
    return reason;
}

function normalizeSource(value) {
    const source = value == null ? "card" : String(value).trim().toLowerCase();
    if (!VALID_SOURCES.has(source)) {
        throw new FeedbackStoreError("invalid_argument", "invalid feedback source");
    }
    return source;
}

function normalizeOperation(value) {
    const operation = value == null ? "set" : String(value).trim().toLowerCase();
    if (!VALID_OPERATIONS.has(operation)) {
        throw new FeedbackStoreError("invalid_argument", "invalid feedback operation");
    }
    return operation;
}

function stableJsonArray(value) {
    if (!Array.isArray(value))
        return null;
    const normalized = [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].sort();
    return normalized.length ? JSON.stringify(normalized) : null;
}

function sha256(value) {
    return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function toSafePreview(value, mode, maxChars) {
    if (value === undefined || value === null)
        return { text: null, truncated: false, chars: 0, hash: null };
    const text = String(value);
    if (mode === "none") {
        return {
            text: null,
            truncated: false,
            chars: [...text].length,
            hash: sha256(text),
        };
    }
    const effectiveLimit = mode === "full" ? Math.max(maxChars, text.length) : maxChars;
    const preview = effectiveLimit > 0 ? text.slice(0, effectiveLimit) : "";
    return {
        text: preview || null,
        truncated: preview.length < text.length,
        chars: [...text].length,
        hash: sha256(text),
    };
}

function numberFromSqlite(value) {
    return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}

function ensurePrivateDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
        fs.chmodSync(directory, 0o700);
    }
    catch {
        // A read-only or platform-specific filesystem may reject chmod. The
        // database open below will still fail closed if it cannot be created.
    }
}

class FeedbackStore {
    constructor(options = {}) {
        this.databasePath = path.resolve(requireString(options.databasePath, "databasePath", 8192));
        this.contentMode = VALID_CONTENT_MODES.has(options.contentMode) ? options.contentMode : "preview";
        this.maxPromptChars = clampInteger(options.maxPromptChars, 2000, 0, 100000);
        this.maxAnswerChars = clampInteger(options.maxAnswerChars, 4000, 0, 200000);
        this.cleanupEnabled = options.cleanupEnabled === true;
        this.retentionDays = clampInteger(options.retentionDays, 400, 1, 3650);
        this.contentRetentionDays = clampInteger(
            options.contentRetentionDays,
            this.retentionDays,
            1,
            3650,
        );
        this.profileRetentionDays = clampInteger(
            options.profileRetentionDays,
            DEFAULT_PROFILE_RETENTION_DAYS,
            1,
            3650,
        );
        this.identityDisplay = VALID_IDENTITY_DISPLAYS.has(options.identityDisplay)
            ? options.identityDisplay
            : "positive-only";
        this.maxVisibleNames = clampInteger(options.maxVisibleNames, 2, 0, 10);
        this.pruneIntervalMs = clampInteger(
            options.pruneIntervalMs,
            DEFAULT_PRUNE_INTERVAL_MS,
            60000,
            7 * DEFAULT_PRUNE_INTERVAL_MS,
        );
        this.lastPrunedAtMs = Date.now();
        this.closed = false;
        ensurePrivateDirectory(path.dirname(this.databasePath));
        this.db = new DatabaseSync(this.databasePath);
        try {
            fs.chmodSync(this.databasePath, 0o600);
        }
        catch {
            // Directory mode remains the primary protection on platforms that
            // do not expose POSIX chmod semantics.
        }
        this._configureConnection();
        this._migrate();
        this._ensureV8Extensions();
        this._ensureV9Extensions();
        this._transaction(() => {
            if (!this.db.prepare("PRAGMA table_info(turns)").all().some(column => column.name === "chat_type"))
                this.db.exec("ALTER TABLE turns ADD COLUMN chat_type TEXT CHECK(chat_type IN ('group','p2p'))");
        });
        this.actorHashSalt = this._loadOrCreateActorHashSalt(options.actorHashSalt);
        if (this.cleanupEnabled && options.pruneOnOpen !== false) {
            this.prune({
                retentionDays: this.retentionDays,
                contentRetentionDays: this.contentRetentionDays,
            });
        }
    }

    _assertOpen() {
        if (this.closed) {
            throw new FeedbackStoreError("store_closed", "feedback store is closed");
        }
    }

    _configureConnection() {
        this.db.exec("PRAGMA busy_timeout = 1000");
        this.db.exec("PRAGMA foreign_keys = ON");
        this.db.exec("PRAGMA journal_mode = WAL");
        this.db.exec("PRAGMA synchronous = NORMAL");
        this.db.exec("PRAGMA wal_autocheckpoint = 256");
        this.db.exec("PRAGMA journal_size_limit = 16777216");
    }

    _migrate() {
        const current = numberFromSqlite(this.db.prepare("PRAGMA user_version").get().user_version);
        if (current > SCHEMA_VERSION) {
            throw new FeedbackStoreError("schema_too_new", "feedback database schema is newer than this plugin");
        }
        if (current === SCHEMA_VERSION)
            return;
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS feedback_meta (
                    key TEXT NOT NULL PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS turns (
                    turn_id TEXT NOT NULL PRIMARY KEY,
                    channel TEXT NOT NULL,
                    account_id TEXT NOT NULL,
                    chat_id TEXT NOT NULL,
                    thread_id TEXT,
                    session_key TEXT,
                    session_id TEXT,
                    run_id TEXT,
                    agent_id TEXT,
                    requester_actor_hash TEXT,
                    prompt_message_id TEXT NOT NULL,
                    primary_answer_message_id TEXT UNIQUE,
                    status TEXT NOT NULL CHECK (
                        status IN ('active', 'completed', 'failed', 'aborted', 'no_reply')
                    ),
                    started_at_ms INTEGER NOT NULL,
                    completed_at_ms INTEGER,
                    prompt_chars INTEGER NOT NULL DEFAULT 0,
                    answer_chars INTEGER NOT NULL DEFAULT 0,
                    prompt_sha256 TEXT,
                    answer_sha256 TEXT,
                    prompt_preview TEXT,
                    answer_preview TEXT,
                    content_truncated INTEGER NOT NULL DEFAULT 0,
                    eligible_skills_json TEXT,
                    config_version TEXT,
                    plugin_version TEXT,
                    patch_id TEXT,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_feedback_turns_time
                    ON turns (completed_at_ms DESC, started_at_ms DESC, turn_id);
                CREATE INDEX IF NOT EXISTS idx_feedback_turns_agent_time
                    ON turns (agent_id, completed_at_ms DESC, turn_id);
                CREATE INDEX IF NOT EXISTS idx_feedback_turns_session_time
                    ON turns (session_key, completed_at_ms DESC, turn_id);
                CREATE INDEX IF NOT EXISTS idx_feedback_turns_conversation_time
                    ON turns (account_id, chat_id, thread_id, completed_at_ms DESC, turn_id);
                CREATE INDEX IF NOT EXISTS idx_feedback_turns_run
                    ON turns (run_id, turn_id);
                CREATE INDEX IF NOT EXISTS idx_feedback_turns_prompt
                    ON turns (channel, account_id, prompt_message_id, started_at_ms DESC);

                CREATE TABLE IF NOT EXISTS feedback_events (
                    event_id TEXT NOT NULL PRIMARY KEY,
                    provider_event_id TEXT UNIQUE,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    turn_id TEXT NOT NULL,
                    actor_hash TEXT NOT NULL,
                    source TEXT NOT NULL CHECK (source IN ('card', 'reaction', 'admin')),
                    operation TEXT NOT NULL CHECK (operation IN ('set', 'clear')),
                    signal TEXT NOT NULL CHECK (
                        signal IN (
                            'helpful', 'resolved', 'needs_improvement',
                            'thumbsup', 'thumbsdown', 'done'
                        )
                    ),
                    normalized_score INTEGER NOT NULL,
                    reason_code TEXT,
                    comment_preview TEXT,
                    occurred_at_ms INTEGER NOT NULL,
                    ingested_at_ms INTEGER NOT NULL,
                    FOREIGN KEY (turn_id) REFERENCES turns(turn_id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_feedback_events_turn_time
                    ON feedback_events (turn_id, occurred_at_ms, event_id);
                CREATE INDEX IF NOT EXISTS idx_feedback_events_signal_time
                    ON feedback_events (signal, occurred_at_ms, event_id);

                CREATE TABLE IF NOT EXISTS feedback_current (
                    turn_id TEXT NOT NULL,
                    actor_hash TEXT NOT NULL,
                    source TEXT NOT NULL CHECK (source IN ('card', 'reaction', 'admin')),
                    signal TEXT NOT NULL,
                    normalized_score INTEGER NOT NULL,
                    reason_code TEXT,
                    latest_event_id TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (turn_id, actor_hash, source),
                    FOREIGN KEY (turn_id) REFERENCES turns(turn_id) ON DELETE CASCADE,
                    FOREIGN KEY (latest_event_id) REFERENCES feedback_events(event_id)
                );

                CREATE INDEX IF NOT EXISTS idx_feedback_current_signal
                    ON feedback_current (signal, updated_at_ms DESC, turn_id);

                CREATE TABLE IF NOT EXISTS turn_skill_events (
                    skill_event_id TEXT NOT NULL PRIMARY KEY,
                    dedupe_key TEXT NOT NULL UNIQUE,
                    turn_id TEXT NOT NULL,
                    run_id TEXT,
                    skill_key TEXT NOT NULL,
                    skill_name TEXT NOT NULL,
                    skill_source TEXT NOT NULL,
                    activation TEXT NOT NULL CHECK (activation IN ('command', 'read')),
                    skill_file_hash TEXT,
                    tool_name TEXT,
                    tool_call_id TEXT,
                    occurred_at_ms INTEGER NOT NULL,
                    FOREIGN KEY (turn_id) REFERENCES turns(turn_id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_feedback_skill_turn
                    ON turn_skill_events (turn_id, skill_key, occurred_at_ms);
                CREATE INDEX IF NOT EXISTS idx_feedback_skill_name_time
                    ON turn_skill_events (skill_key, occurred_at_ms DESC, turn_id);

                PRAGMA user_version = 1;
            `);
            this.db.exec("COMMIT");
        }
        catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /**
     * Additive v8 extensions intentionally do not advance PRAGMA user_version.
     * The v7 store rejects databases newer than schema version 1, while it
     * safely ignores this sidecar table during a rollback.
     */
    _ensureV8Extensions() {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS feedback_actor_profiles (
                    account_id TEXT NOT NULL,
                    actor_hash TEXT NOT NULL,
                    display_name TEXT NOT NULL,
                    avatar_url TEXT,
                    observed_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (account_id, actor_hash)
                );

                CREATE INDEX IF NOT EXISTS idx_feedback_actor_profiles_expiry
                    ON feedback_actor_profiles (expires_at_ms);

                CREATE INDEX IF NOT EXISTS idx_feedback_events_effective_state
                    ON feedback_events (
                        turn_id, actor_hash, source, signal,
                        occurred_at_ms DESC, ingested_at_ms DESC, event_id DESC
                    );
            `);
            this.db.exec("COMMIT");
        }
        catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /**
     * Additive v9 transport/display projections. As with v8, user_version stays
     * at 1 so an older plugin can safely reopen the database after rollback.
     *
     * Only the CardKit sequence high-water mark and short-lived Feishu open_id
     * references live here. Full answer/card JSON is deliberately never stored.
     */
    _ensureV9Extensions() {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS feedback_card_sequences (
                    turn_id TEXT NOT NULL PRIMARY KEY,
                    answer_message_id TEXT NOT NULL UNIQUE,
                    last_sequence INTEGER NOT NULL DEFAULT 0
                        CHECK (last_sequence >= 0),
                    updated_at_ms INTEGER NOT NULL,
                    FOREIGN KEY (turn_id) REFERENCES turns(turn_id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS feedback_turn_actor_display_refs (
                    turn_id TEXT NOT NULL,
                    actor_hash TEXT NOT NULL,
                    open_id TEXT NOT NULL,
                    observed_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (turn_id, actor_hash),
                    FOREIGN KEY (turn_id) REFERENCES turns(turn_id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_feedback_display_refs_expiry
                    ON feedback_turn_actor_display_refs (expires_at_ms);
            `);
            this.db.exec("COMMIT");
        }
        catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    _loadOrCreateActorHashSalt(configuredSalt) {
        const existing = this.db
            .prepare("SELECT value FROM feedback_meta WHERE key = ?")
            .get("actor_hash_salt");
        if (existing?.value) {
            return Buffer.from(existing.value, "base64");
        }
        const salt = configuredSalt
            ? Buffer.from(String(configuredSalt))
            : crypto.randomBytes(32);
        const now = Date.now();
        this.db.prepare(`
            INSERT INTO feedback_meta (key, value, updated_at_ms)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO NOTHING
        `).run("actor_hash_salt", salt.toString("base64"), now);
        const persisted = this.db
            .prepare("SELECT value FROM feedback_meta WHERE key = ?")
            .get("actor_hash_salt");
        return Buffer.from(persisted.value, "base64");
    }

    _transaction(fn) {
        this._assertOpen();
        const nested = (this._transactionDepth ?? 0) > 0;
        const savepoint = 'feedback_' + (this._transactionSerial = (this._transactionSerial ?? 0) + 1);
        this.db.exec(nested ? 'SAVEPOINT ' + savepoint : 'BEGIN IMMEDIATE');
        this._transactionDepth = (this._transactionDepth ?? 0) + 1;
        try {
            const result = fn();
            this.db.exec(nested ? 'RELEASE SAVEPOINT ' + savepoint : 'COMMIT');
            return result;
        } catch (error) {
            this.db.exec(nested ? 'ROLLBACK TO SAVEPOINT ' + savepoint : 'ROLLBACK');
            if (nested) this.db.exec('RELEASE SAVEPOINT ' + savepoint);
            throw error;
        } finally { this._transactionDepth--; }
    }

    hashActor(accountId, actorOpenId) {
        this._assertOpen();
        const account = requireString(accountId, "accountId", 512);
        const actor = requireString(actorOpenId, "actorOpenId", 1024);
        return crypto
            .createHmac("sha256", this.actorHashSalt)
            .update(account)
            .update("\0")
            .update(actor)
            .digest("hex");
    }

    upsertActorProfile(input) {
        this._assertOpen();
        const accountId = requireString(input.accountId, "accountId", 512);
        const actorHash = this.hashActor(
            accountId,
            input.actorOpenId ?? input.actorId,
        );
        const displayName = requireString(input.displayName, "displayName", 256);
        const avatarUrl = optionalString(input.avatarUrl, 4096);
        const now = Date.now();
        const observedAtMs = normalizeTimestamp(input.observedAtMs ?? input.observedAt, now);
        const retentionDays = clampInteger(
            input.retentionDays,
            this.profileRetentionDays,
            1,
            3650,
        );
        const expiresAtMs = normalizeTimestamp(
            input.expiresAtMs,
            observedAtMs + retentionDays * 86400000,
        );
        this.db.prepare(`
            INSERT INTO feedback_actor_profiles (
                account_id, actor_hash, display_name, avatar_url,
                observed_at_ms, expires_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, actor_hash) DO UPDATE SET
                display_name = excluded.display_name,
                avatar_url = excluded.avatar_url,
                observed_at_ms = excluded.observed_at_ms,
                expires_at_ms = excluded.expires_at_ms,
                updated_at_ms = excluded.updated_at_ms
            WHERE excluded.observed_at_ms >= feedback_actor_profiles.observed_at_ms
        `).run(
            accountId,
            actorHash,
            displayName,
            avatarUrl,
            observedAtMs,
            expiresAtMs,
            now,
        );
        const profile = this.db.prepare(`
            SELECT display_name, avatar_url, observed_at_ms, expires_at_ms, updated_at_ms
            FROM feedback_actor_profiles
            WHERE account_id = ? AND actor_hash = ?
        `).get(accountId, actorHash);
        return {
            actorHash,
            displayName: profile.display_name,
            avatarUrl: profile.avatar_url,
            observedAtMs: numberFromSqlite(profile.observed_at_ms),
            expiresAtMs: numberFromSqlite(profile.expires_at_ms),
            updatedAtMs: numberFromSqlite(profile.updated_at_ms),
        };
    }

    _shouldRetainActorDisplayRef(input, signal, source, operation) {
        if (
            input.actorIdType !== "open_id" ||
            source === "admin" ||
            operation !== "set"
        ) {
            return false;
        }
        const identityDisplay = VALID_IDENTITY_DISPLAYS.has(input.identityDisplay)
            ? input.identityDisplay
            : this.identityDisplay;
        if (identityDisplay === "none")
            return false;
        if (identityDisplay === "all")
            return true;
        return signal === "helpful" ||
            signal === "thumbsup" ||
            signal === "resolved" ||
            signal === "done";
    }

    _upsertActorDisplayRef(input) {
        const openId = requireString(
            input.actorOpenId ?? input.actorId,
            "actorOpenId",
            1024,
        );
        const retentionDays = clampInteger(
            input.identityRetentionDays,
            this.profileRetentionDays,
            1,
            3650,
        );
        const observedAtMs = normalizeTimestamp(
            input.observedAtMs ?? input.occurredAtMs ?? input.occurredAt,
        );
        const expiresAtMs = observedAtMs + retentionDays * 86400000;
        this.db.prepare(`
            INSERT INTO feedback_turn_actor_display_refs (
                turn_id, actor_hash, open_id,
                observed_at_ms, expires_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(turn_id, actor_hash) DO UPDATE SET
                open_id = excluded.open_id,
                observed_at_ms = excluded.observed_at_ms,
                expires_at_ms = excluded.expires_at_ms,
                updated_at_ms = excluded.updated_at_ms
            WHERE excluded.observed_at_ms >=
                feedback_turn_actor_display_refs.observed_at_ms
        `).run(
            input.turnId,
            input.actorHash,
            openId,
            observedAtMs,
            expiresAtMs,
            Date.now(),
        );
    }

    getTurn(turnId) {
        this._assertOpen();
        return this.db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(normalizeTurnId(turnId));
    }

    registerTurn(input) {
        this._assertOpen();
        const now = Date.now();
        this._maybePrune(now);
        const turnId = normalizeTurnId(input.turnId ?? crypto.randomUUID());
        const channel = optionalString(input.channel, 64) ?? "feishu";
        const accountId = requireString(input.accountId, "accountId", 512);
        const chatId = requireString(input.chatId, "chatId", 1024);
        const promptMessageId = requireString(
            input.promptMessageId ?? input.sourceMessageId,
            "promptMessageId",
            1024,
        );
        const startedAtMs = normalizeTimestamp(input.startedAtMs ?? input.startedAt, now);
        const prompt = toSafePreview(
            input.promptText,
            input.contentMode ?? this.contentMode,
            input.maxPromptChars ?? this.maxPromptChars,
        );
        const requesterOpenId = input.requesterOpenId ?? input.requesterId;
        const requesterActorHash = requesterOpenId
            ? this.hashActor(accountId, requesterOpenId)
            : null;
        const values = {
            turnId,
            channel,
            accountId,
            chatId,
            threadId: optionalString(input.threadId, 1024),
            sessionKey: optionalString(input.sessionKey, 2048),
            sessionId: optionalString(input.sessionId, 512),
            runId: optionalString(input.runId, 512),
            agentId: optionalString(input.agentId, 512),
            requesterActorHash,
            promptMessageId,
            answerMessageId: optionalString(input.answerMessageId, 1024),
            status: normalizeStatus(input.status, "active"),
            startedAtMs,
            promptChars: prompt.chars,
            promptSha256: prompt.hash,
            promptPreview: prompt.text,
            contentTruncated: prompt.truncated ? 1 : 0,
            eligibleSkillsJson: stableJsonArray(input.eligibleSkills),
            configVersion: optionalString(input.configVersion, 256),
            pluginVersion: optionalString(input.pluginVersion, 128),
            patchId: optionalString(input.patchId, 256),
            now,
        };
        const existing = this.db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId);
        if (existing && (
            existing.channel !== channel ||
            existing.account_id !== accountId ||
            existing.chat_id !== chatId ||
            existing.prompt_message_id !== promptMessageId ||
            (
                values.answerMessageId &&
                existing.primary_answer_message_id &&
                existing.primary_answer_message_id !== values.answerMessageId
            )
        )) {
            throw new FeedbackStoreError("turn_identity_mismatch", "turn identity does not match the existing record");
        }
        this.db.prepare(`
            INSERT INTO turns (
                turn_id, channel, account_id, chat_id, thread_id,
                session_key, session_id, run_id, agent_id,
                requester_actor_hash, prompt_message_id, primary_answer_message_id, status,
                started_at_ms, prompt_chars, prompt_sha256, prompt_preview,
                content_truncated, eligible_skills_json, config_version,
                plugin_version, patch_id, created_at_ms, updated_at_ms
            ) VALUES (
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?
            )
            ON CONFLICT(turn_id) DO UPDATE SET
                thread_id = COALESCE(excluded.thread_id, turns.thread_id),
                session_key = COALESCE(excluded.session_key, turns.session_key),
                session_id = COALESCE(excluded.session_id, turns.session_id),
                run_id = COALESCE(excluded.run_id, turns.run_id),
                agent_id = COALESCE(excluded.agent_id, turns.agent_id),
                requester_actor_hash = COALESCE(turns.requester_actor_hash, excluded.requester_actor_hash),
                primary_answer_message_id = COALESCE(
                    turns.primary_answer_message_id,
                    excluded.primary_answer_message_id
                ),
                prompt_chars = CASE WHEN excluded.prompt_chars > 0 THEN excluded.prompt_chars ELSE turns.prompt_chars END,
                prompt_sha256 = COALESCE(excluded.prompt_sha256, turns.prompt_sha256),
                prompt_preview = COALESCE(excluded.prompt_preview, turns.prompt_preview),
                content_truncated = MAX(turns.content_truncated, excluded.content_truncated),
                eligible_skills_json = COALESCE(excluded.eligible_skills_json, turns.eligible_skills_json),
                config_version = COALESCE(excluded.config_version, turns.config_version),
                plugin_version = COALESCE(excluded.plugin_version, turns.plugin_version),
                patch_id = COALESCE(excluded.patch_id, turns.patch_id),
                updated_at_ms = excluded.updated_at_ms
        `).run(
            values.turnId,
            values.channel,
            values.accountId,
            values.chatId,
            values.threadId,
            values.sessionKey,
            values.sessionId,
            values.runId,
            values.agentId,
            values.requesterActorHash,
            values.promptMessageId,
            values.answerMessageId,
            values.status,
            values.startedAtMs,
            values.promptChars,
            values.promptSha256,
            values.promptPreview,
            values.contentTruncated,
            values.eligibleSkillsJson,
            values.configVersion,
            values.pluginVersion,
            values.patchId,
            values.now,
            values.now,
        );
        if (input.chatType === 'group' || input.chatType === 'p2p')
            this.db.prepare('UPDATE turns SET chat_type=COALESCE(chat_type,?) WHERE turn_id=?').run(input.chatType, turnId);
        return this.getTurn(turnId);
    }

    _requireTurnContext(input, requireMessage = true) {
        const turnId = normalizeTurnId(input.turnId);
        const turn = this.db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId);
        if (!turn) {
            throw new FeedbackStoreError("turn_not_found", "feedback turn was not found");
        }
        if (input.accountId !== undefined && requireString(input.accountId, "accountId", 512) !== turn.account_id) {
            throw new FeedbackStoreError("turn_context_mismatch", "feedback account does not match the turn");
        }
        if (input.chatId !== undefined && requireString(input.chatId, "chatId", 1024) !== turn.chat_id) {
            throw new FeedbackStoreError("turn_context_mismatch", "feedback chat does not match the turn");
        }
        if (requireMessage) {
            const messageId = requireString(input.messageId ?? input.answerMessageId, "messageId", 1024);
            if (!turn.primary_answer_message_id || messageId !== turn.primary_answer_message_id) {
                throw new FeedbackStoreError("turn_context_mismatch", "feedback message does not match the turn");
            }
        }
        return turn;
    }

    finalizeTurn(input) {
        this._assertOpen();
        const turn = this._requireTurnContext(input, false);
        const answerMessageId = requireString(input.answerMessageId, "answerMessageId", 1024);
        if (turn.primary_answer_message_id && turn.primary_answer_message_id !== answerMessageId) {
            throw new FeedbackStoreError("turn_context_mismatch", "answer message does not match the finalized turn");
        }
        const now = Date.now();
        const answer = toSafePreview(
            input.answerText,
            input.contentMode ?? this.contentMode,
            input.maxAnswerChars ?? this.maxAnswerChars,
        );
        const status = normalizeStatus(input.status, "completed");
        const completedAtMs = normalizeTimestamp(input.completedAtMs ?? input.completedAt, now);
        const cardSequence = clampInteger(
            input.cardSequence,
            0,
            0,
            Number.MAX_SAFE_INTEGER,
        );
        return this._transaction(() => {
            const existingSequence = this.db.prepare(`
                SELECT answer_message_id
                FROM feedback_card_sequences
                WHERE turn_id = ?
            `).get(turn.turn_id);
            if (
                existingSequence?.answer_message_id &&
                existingSequence.answer_message_id !== answerMessageId
            ) {
                throw new FeedbackStoreError(
                    "turn_context_mismatch",
                    "answer message does not match the feedback card sequence",
                );
            }
            const result = this.db.prepare(`
                UPDATE turns
                SET primary_answer_message_id = ?,
                    status = ?,
                    completed_at_ms = ?,
                    answer_chars = ?,
                    answer_sha256 = ?,
                    answer_preview = ?,
                    content_truncated = MAX(content_truncated, ?),
                    session_key = COALESCE(?, session_key),
                    session_id = COALESCE(?, session_id),
                    run_id = COALESCE(?, run_id),
                    agent_id = COALESCE(?, agent_id),
                    updated_at_ms = ?
                WHERE turn_id = ?
            `).run(
                answerMessageId,
                status,
                completedAtMs,
                answer.chars,
                answer.hash,
                answer.text,
                answer.truncated ? 1 : 0,
                optionalString(input.sessionKey, 2048),
                optionalString(input.sessionId, 512),
                optionalString(input.runId, 512),
                optionalString(input.agentId, 512),
                now,
                turn.turn_id,
            );
            if (numberFromSqlite(result.changes) !== 1) {
                throw new FeedbackStoreError("turn_not_found", "feedback turn was not finalized");
            }
            this.db.prepare(`
                INSERT INTO feedback_card_sequences (
                    turn_id, answer_message_id, last_sequence, updated_at_ms
                ) VALUES (?, ?, ?, ?)
                ON CONFLICT(turn_id) DO UPDATE SET
                    last_sequence = MAX(
                        feedback_card_sequences.last_sequence,
                        excluded.last_sequence
                    ),
                    updated_at_ms = excluded.updated_at_ms
            `).run(turn.turn_id, answerMessageId, cardSequence, now);
            return this.getTurn(turn.turn_id);
        });
    }

    /**
     * Atomically reserve a sequence that is newer than both the persisted
     * high-water mark and the current Unix second. Reserving before the API
     * call makes retries safe: failed calls only burn a sequence number.
     */
    reserveCardSequence(input) {
        this._assertOpen();
        const turn = this._requireTurnContext(input, true);
        const requestedFloor = clampInteger(
            input.minimumSequence,
            Math.floor(Date.now() / 1000),
            1,
            Number.MAX_SAFE_INTEGER,
        );
        return this._transaction(() => {
            const existing = this.db.prepare(`
                SELECT answer_message_id, last_sequence
                FROM feedback_card_sequences
                WHERE turn_id = ?
            `).get(turn.turn_id);
            if (
                existing?.answer_message_id &&
                existing.answer_message_id !== turn.primary_answer_message_id
            ) {
                throw new FeedbackStoreError(
                    "turn_context_mismatch",
                    "feedback card sequence belongs to another answer message",
                );
            }
            const lastSequence = existing
                ? numberFromSqlite(existing.last_sequence)
                : 0;
            const sequence = Math.max(lastSequence + 1, requestedFloor);
            this.db.prepare(`
                INSERT INTO feedback_card_sequences (
                    turn_id, answer_message_id, last_sequence, updated_at_ms
                ) VALUES (?, ?, ?, ?)
                ON CONFLICT(turn_id) DO UPDATE SET
                    answer_message_id = excluded.answer_message_id,
                    last_sequence = excluded.last_sequence,
                    updated_at_ms = excluded.updated_at_ms
            `).run(
                turn.turn_id,
                turn.primary_answer_message_id,
                sequence,
                Date.now(),
            );
            return {
                turnId: turn.turn_id,
                answerMessageId: turn.primary_answer_message_id,
                sequence,
            };
        });
    }

    findTurnByMessage(input) {
        this._assertOpen();
        const accountId = requireString(input.accountId, "accountId", 512);
        const messageId = requireString(input.messageId, "messageId", 1024);
        const chatId = input.chatId === undefined ? null : requireString(input.chatId, "chatId", 1024);
        const sql = chatId
            ? `SELECT * FROM turns
               WHERE account_id = ? AND chat_id = ? AND primary_answer_message_id = ?
               ORDER BY completed_at_ms DESC LIMIT 1`
            : `SELECT * FROM turns
               WHERE account_id = ? AND primary_answer_message_id = ?
               ORDER BY completed_at_ms DESC LIMIT 1`;
        return chatId
            ? this.db.prepare(sql).get(accountId, chatId, messageId)
            : this.db.prepare(sql).get(accountId, messageId);
    }

    _currentFeedback(turnId, actorHash, source) {
        return this.db.prepare(`
            SELECT turn_id, actor_hash, source, signal, normalized_score,
                   reason_code, latest_event_id, created_at_ms, updated_at_ms
            FROM feedback_current
            WHERE turn_id = ? AND actor_hash = ? AND source = ?
        `).get(turnId, actorHash, source);
    }

    recordFeedbackSelection(input) {
        this._assertOpen();
        const source = normalizeSource(input.source);
        const operation = normalizeOperation(input.operation);
        const signal = normalizeSignal(input.signal);
        const reason = normalizeReason(input.reason, signal, source, input.allowUnspecifiedReason === true);
        const turn = this._requireTurnContext(input, true);
        const actorHash = this.hashActor(turn.account_id, input.actorOpenId ?? input.actorId);
        const occurredAtMs = normalizeTimestamp(input.occurredAtMs ?? input.occurredAt);
        const ingestedAtMs = Date.now();
        const providerEventId = optionalString(input.providerEventId, 1024);
        const idempotencyKey = optionalString(input.idempotencyKey, 512) ?? sha256([
            turn.account_id,
            turn.chat_id,
            turn.primary_answer_message_id,
            actorHash,
            source,
            operation,
            signal,
            reason ?? "",
            occurredAtMs,
        ].join("\0"));
        const existing = this.db.prepare(`
            SELECT event_id FROM feedback_events WHERE idempotency_key = ?
        `).get(idempotencyKey);
        if (existing) {
            if (this._shouldRetainActorDisplayRef(input, signal, source, operation)) {
                this._upsertActorDisplayRef({
                    ...input,
                    turnId: turn.turn_id,
                    actorHash,
                    observedAtMs: occurredAtMs,
                });
            }
            return {
                accepted: true,
                duplicate: true,
                eventId: existing.event_id,
                turnId: turn.turn_id,
                current: this._currentFeedback(turn.turn_id, actorHash, source) ?? null,
            };
        }
        const eventId = crypto.randomUUID();
        return this._transaction(() => {
            const providerDuplicate = providerEventId
                ? this.db.prepare("SELECT event_id FROM feedback_events WHERE provider_event_id = ?").get(providerEventId)
                : null;
            if (providerDuplicate) {
                return {
                    accepted: true,
                    duplicate: true,
                    eventId: providerDuplicate.event_id,
                    turnId: turn.turn_id,
                    current: this._currentFeedback(turn.turn_id, actorHash, source) ?? null,
                };
            }
            this.db.prepare(`
                INSERT INTO feedback_events (
                    event_id, provider_event_id, idempotency_key, turn_id,
                    actor_hash, source, operation, signal, normalized_score,
                    reason_code, comment_preview, occurred_at_ms, ingested_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                eventId,
                providerEventId,
                idempotencyKey,
                turn.turn_id,
                actorHash,
                source,
                operation,
                signal,
                SIGNAL_SCORES[signal],
                reason,
                optionalString(input.comment, 1000),
                occurredAtMs,
                ingestedAtMs,
            );
            if (operation === "clear") {
                this.db.prepare(`
                    DELETE FROM feedback_current
                    WHERE turn_id = ? AND actor_hash = ? AND source = ? AND signal = ?
                      AND updated_at_ms <= ?
                `).run(turn.turn_id, actorHash, source, signal, occurredAtMs);
            }
            else {
                this.db.prepare(`
                    INSERT INTO feedback_current (
                        turn_id, actor_hash, source, signal, normalized_score,
                        reason_code, latest_event_id, created_at_ms, updated_at_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(turn_id, actor_hash, source) DO UPDATE SET
                        signal = excluded.signal,
                        normalized_score = excluded.normalized_score,
                        reason_code = excluded.reason_code,
                        latest_event_id = excluded.latest_event_id,
                        updated_at_ms = excluded.updated_at_ms
                    WHERE excluded.updated_at_ms >= feedback_current.updated_at_ms
                `).run(
                    turn.turn_id,
                    actorHash,
                    source,
                    signal,
                    SIGNAL_SCORES[signal],
                    reason,
                    eventId,
                    occurredAtMs,
                    occurredAtMs,
                );
            }
            if (this._shouldRetainActorDisplayRef(input, signal, source, operation)) {
                this._upsertActorDisplayRef({
                    ...input,
                    turnId: turn.turn_id,
                    actorHash,
                    observedAtMs: occurredAtMs,
                });
            }
            return {
                accepted: true,
                duplicate: false,
                eventId,
                turnId: turn.turn_id,
                current: this._currentFeedback(turn.turn_id, actorHash, source) ?? null,
            };
        });
    }

    recordReactionFeedback(input) {
        const emojiType = requireString(input.emojiType, "emojiType", 128).toUpperCase();
        const signalMap = isObject(input.signalMap) ? input.signalMap : DEFAULT_REACTION_MAP;
        const signal = signalMap[emojiType];
        if (!signal || !VALID_SIGNALS.has(signal)) {
            return { recorded: false, reason: "unsupported_reaction" };
        }
        const turn = input.turnId
            ? this._requireTurnContext({
                turnId: input.turnId,
                accountId: input.accountId,
                chatId: input.chatId,
                messageId: input.messageId,
            }, true)
            : this.findTurnByMessage(input);
        if (!turn) {
            return { recorded: false, reason: "turn_not_found" };
        }
        const action = String(input.action ?? "created").toLowerCase();
        const operation = action === "deleted" || action === "remove" ? "clear" : "set";
        const result = this.recordFeedbackSelection({
            ...input,
            turnId: turn.turn_id,
            accountId: turn.account_id,
            chatId: turn.chat_id,
            messageId: turn.primary_answer_message_id,
            source: "reaction",
            operation,
            signal,
            providerEventId: input.providerEventId
                ? `${input.providerEventId}:${operation}`
                : undefined,
        });
        return { recorded: !result.duplicate, ...result };
    }

    queryTurnFeedbackAggregate(input) {
        this._assertOpen();
        const requireMessage = input.messageId !== undefined || input.answerMessageId !== undefined;
        const turn = this._requireTurnContext(input, requireMessage);
        const identityDisplay = VALID_IDENTITY_DISPLAYS.has(input.identityDisplay)
            ? input.identityDisplay
            : this.identityDisplay;
        const maxVisibleNames = clampInteger(
            input.maxVisibleNames,
            this.maxVisibleNames,
            0,
            10,
        );
        const viewerActorId = input.viewerActorOpenId ??
            input.viewerActorId ??
            input.actorOpenId ??
            input.actorId;
        const viewerActorHash = viewerActorId
            ? this.hashActor(turn.account_id, viewerActorId)
            : null;
        const rows = this.db.prepare(`
            WITH filtered_turns AS (
                SELECT * FROM turns WHERE turn_id = ?
            ),
            ${effectiveFeedbackCtes()}
            SELECT
                ef.actor_hash,
                ef.dimension,
                ef.canonical_signal AS signal,
                ef.reason_code,
                ef.source,
                ef.occurred_at_ms,
                ef.ingested_at_ms,
                p.display_name,
                p.avatar_url,
                r.open_id
            FROM effective_feedback ef
            LEFT JOIN feedback_actor_profiles p
              ON p.account_id = ?
             AND p.actor_hash = ef.actor_hash
             AND (? = 0 OR p.expires_at_ms >= ?)
            LEFT JOIN feedback_turn_actor_display_refs r
              ON r.turn_id = ef.turn_id
             AND r.actor_hash = ef.actor_hash
             AND (? = 0 OR r.expires_at_ms >= ?)
            ORDER BY
                ef.ingested_at_ms DESC,
                ef.occurred_at_ms DESC,
                ef.event_id DESC
        `).all(turn.turn_id, turn.account_id, Number(this.cleanupEnabled), Date.now(), Number(this.cleanupEnabled), Date.now());
        const participants = new Set();
        const bySignal = {
            helpful: [],
            resolved: [],
            needs_improvement: [],
        };
        const reasons = new Map();
        let unclassifiedReasonCount = 0;
        let updatedAtMs = 0;
        let requesterResolved = false;
        const viewer = {
            selectedSignal: null,
            selectedReason: null,
            qualitySignal: null,
            qualityReason: null,
            outcomeResolved: false,
        };
        for (const row of rows) {
            participants.add(row.actor_hash);
            updatedAtMs = Math.max(updatedAtMs, numberFromSqlite(row.ingested_at_ms));
            bySignal[row.signal]?.push(row);
            if (row.signal === "needs_improvement") {
                if (row.reason_code) {
                    reasons.set(row.reason_code, (reasons.get(row.reason_code) ?? 0) + 1);
                }
                else {
                    unclassifiedReasonCount += 1;
                }
            }
            if (
                row.signal === "resolved" &&
                turn.requester_actor_hash &&
                row.actor_hash === turn.requester_actor_hash
            ) {
                requesterResolved = true;
            }
            if (viewerActorHash && row.actor_hash === viewerActorHash) {
                viewer.selectedSignal = row.signal;
                viewer.selectedReason = row.reason_code ?? null;
                if (row.signal === "helpful" || row.signal === "needs_improvement") {
                    viewer.qualitySignal = row.signal;
                    viewer.qualityReason = row.reason_code ?? null;
                }
                else if (row.signal === "resolved") {
                    viewer.outcomeResolved = true;
                }
            }
        }
        const publicActors = (signal) => {
            const matching = bySignal[signal];
            const visible = [];
            const participantIds = [];
            for (const row of matching) {
                const displayAllowed = identityDisplay === "all" ||
                    (identityDisplay === "positive-only" && signal !== "needs_improvement");
                if (!displayAllowed)
                    continue;
                if (row.open_id && participantIds.length < maxVisibleNames) {
                    participantIds.push(row.open_id);
                }
                if (row.display_name && visible.length < maxVisibleNames) {
                    visible.push({
                        displayName: row.display_name,
                        avatarUrl: row.avatar_url ?? null,
                        isRequester: Boolean(
                            turn.requester_actor_hash &&
                            row.actor_hash === turn.requester_actor_hash
                        ),
                    });
                }
            }
            return {
                count: matching.length,
                actors: visible,
                names: visible.map((actor) => actor.displayName),
                participantIds,
                hiddenCount: Math.max(
                    0,
                    matching.length - Math.max(visible.length, participantIds.length),
                ),
            };
        };
        const helpful = publicActors("helpful");
        const resolved = {
            ...publicActors("resolved"),
            requesterResolved,
        };
        const needsImprovement = {
            ...publicActors("needs_improvement"),
            reasons: [...reasons.entries()]
                .map(([reason, count]) => ({ reason, count }))
                .sort((left, right) => right.count - left.count ||
                    left.reason.localeCompare(right.reason)),
            unclassifiedCount: unclassifiedReasonCount,
        };
        return {
            turnId: turn.turn_id,
            participantCount: participants.size,
            helpful,
            resolved,
            needsImprovement,
            requesterResolutionKnown: Boolean(turn.requester_actor_hash),
            viewer,
            updatedAtMs: updatedAtMs || null,
        };
    }

    _findTurnForSkillEvent(event) {
        if (event.turnId) {
            return this.getTurn(event.turnId);
        }
        const runId = optionalString(event.runId, 512);
        if (runId) {
            const byRun = this.db.prepare(`
                SELECT * FROM turns WHERE run_id = ?
                ORDER BY started_at_ms DESC LIMIT 1
            `).get(runId);
            if (byRun)
                return byRun;
        }
        const sessionKey = optionalString(event.sessionKey, 2048);
        if (!sessionKey)
            return null;
        const ts = normalizeTimestamp(event.ts ?? event.occurredAtMs);
        const agentId = optionalString(event.agentId, 512);
        // A concrete run must never fall back to the previous completed turn
        // in the same long-lived session. During dispatcher registration the
        // new envelope can briefly be active with run_id=NULL; only that active
        // row is eligible and recordSkillUsedEvent will bind the run ID.
        if (runId) {
            return this.db.prepare(`
                SELECT * FROM turns
                WHERE session_key = ?
                  AND status = 'active'
                  AND (? IS NULL OR agent_id IS NULL OR agent_id = ?)
                  AND started_at_ms <= ?
                ORDER BY started_at_ms DESC
                LIMIT 1
            `).get(sessionKey, agentId, agentId, ts);
        }
        return this.db.prepare(`
            SELECT * FROM turns
            WHERE session_key = ?
              AND (? IS NULL OR agent_id IS NULL OR agent_id = ?)
              AND started_at_ms <= ?
              AND (completed_at_ms IS NULL OR completed_at_ms + 300000 >= ?)
            ORDER BY
              CASE WHEN status = 'active' THEN 0 ELSE 1 END,
              started_at_ms DESC
            LIMIT 1
        `).get(sessionKey, agentId, agentId, ts, ts);
    }

    recordSkillUsedEvent(event) {
        this._assertOpen();
        if (event?.type && event.type !== "skill.used") {
            return { recorded: false, reason: "unsupported_event" };
        }
        const turn = this._findTurnForSkillEvent(event ?? {});
        if (!turn) {
            return { recorded: false, reason: "turn_not_found" };
        }
        const skillName = requireString(event.skillName, "skillName", 512);
        const derivedSkillKey = skillName
            .toLowerCase()
            .replace(/[^a-z0-9._:-]+/g, "-")
            .replace(/^-+|-+$/g, "");
        const skillKey = optionalString(event.skillKey, 512) ??
            (derivedSkillKey || `skill-${sha256(skillName).slice(0, 16)}`);
        const activation = String(event.activation ?? "read").toLowerCase();
        if (!["command", "read"].includes(activation)) {
            throw new FeedbackStoreError("invalid_argument", "invalid skill activation");
        }
        const occurredAtMs = normalizeTimestamp(event.ts ?? event.occurredAtMs);
        const runId = optionalString(event.runId, 512) ?? turn.run_id;
        const toolCallId = optionalString(event.toolCallId, 512);
        const dedupeKey = sha256([
            turn.turn_id,
            runId ?? "",
            skillKey,
            activation,
            toolCallId ?? occurredAtMs,
        ].join("\0"));
        const result = this._transaction(() => {
            if (runId && !turn.run_id) {
                this.db.prepare(`
                    UPDATE turns SET run_id = ?, session_id = COALESCE(?, session_id),
                                     updated_at_ms = ?
                    WHERE turn_id = ? AND run_id IS NULL
                `).run(runId, optionalString(event.sessionId, 512), Date.now(), turn.turn_id);
            }
            return this.db.prepare(`
                INSERT OR IGNORE INTO turn_skill_events (
                    skill_event_id, dedupe_key, turn_id, run_id, skill_key,
                    skill_name, skill_source, activation, skill_file_hash,
                    tool_name, tool_call_id, occurred_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                crypto.randomUUID(),
                dedupeKey,
                turn.turn_id,
                runId,
                skillKey,
                skillName,
                optionalString(event.skillSource, 128) ?? "unknown",
                activation,
                event.skillFile ? sha256(path.resolve(String(event.skillFile))) : null,
                optionalString(event.toolName, 256),
                toolCallId,
                occurredAtMs,
            );
        });
        return {
            recorded: numberFromSqlite(result.changes) === 1,
            turnId: turn.turn_id,
            skillKey,
        };
    }

    _normalizeFilters(filters = {}) {
        const normalized = {};
        for (const key of ["accountId", "chatId", "threadId", "agentId", "skill"]) {
            const value = optionalString(filters[key], 2048);
            if (value !== null)
                normalized[key] = value;
        }
        if (filters.fromMs !== undefined)
            normalized.fromMs = normalizeTimestamp(filters.fromMs, 0);
        if (filters.toMs !== undefined)
            normalized.toMs = normalizeTimestamp(filters.toMs, Date.now());
        normalized.limit = clampInteger(filters.limit, 50, 1, 100);
        return normalized;
    }

    _analyticsSql(filters = {}) {
        const normalized = this._normalizeFilters(filters);
        const clauses = ["t.status = 'completed'"];
        const values = [];
        if (normalized.fromMs !== undefined) {
            clauses.push("COALESCE(t.completed_at_ms, t.started_at_ms) >= ?");
            values.push(normalized.fromMs);
        }
        if (normalized.toMs !== undefined) {
            clauses.push("COALESCE(t.completed_at_ms, t.started_at_ms) <= ?");
            values.push(normalized.toMs);
        }
        for (const [key, column] of [
            ["accountId", "t.account_id"],
            ["chatId", "t.chat_id"],
            ["threadId", "COALESCE(t.thread_id, '')"],
            ["agentId", "COALESCE(t.agent_id, '')"],
        ]) {
            if (normalized[key] !== undefined) {
                clauses.push(`${column} = ?`);
                values.push(normalized[key]);
            }
        }
        if (normalized.skill !== undefined) {
            clauses.push(`
                EXISTS (
                    SELECT 1 FROM turn_skill_events tse_filter
                    WHERE tse_filter.turn_id = t.turn_id
                      AND (tse_filter.skill_key = ? OR tse_filter.skill_name = ?)
                )
            `);
            values.push(normalized.skill, normalized.skill);
        }
        const cte = `
            WITH filtered_turns AS (
                SELECT t.* FROM turns t WHERE ${clauses.join(" AND ")}
            ),
            ${effectiveFeedbackCtes()},
            actor_turn_feedback AS (
                SELECT
                    ef.turn_id,
                    ef.actor_hash,
                    MAX(CASE
                        WHEN ef.canonical_signal = 'helpful'
                        THEN 1 ELSE 0
                    END) AS helpful,
                    MAX(CASE
                        WHEN ef.canonical_signal = 'needs_improvement'
                        THEN 1 ELSE 0
                    END) AS needs_improvement,
                    MAX(CASE
                        WHEN ef.canonical_signal = 'resolved'
                        THEN 1 ELSE 0
                    END) AS resolved,
                    MAX(CASE
                        WHEN ef.canonical_signal = 'resolved'
                         AND ft.requester_actor_hash IS NOT NULL
                         AND ef.actor_hash = ft.requester_actor_hash
                        THEN 1 ELSE 0
                    END) AS requester_resolved
                FROM effective_feedback ef
                JOIN filtered_turns ft ON ft.turn_id = ef.turn_id
                GROUP BY ef.turn_id, ef.actor_hash
            ),
            turn_feedback AS (
                SELECT
                    turn_id,
                    COUNT(*) AS votes,
                    SUM(helpful) AS helpful_count,
                    SUM(needs_improvement) AS needs_improvement_count,
                    SUM(resolved) AS resolved_count,
                    SUM(helpful) + SUM(resolved) AS satisfied_count,
                    SUM(helpful) + SUM(resolved) + SUM(needs_improvement)
                        AS quality_votes,
                    MAX(requester_resolved) AS requester_resolved,
                    CASE
                        WHEN SUM(helpful) + SUM(resolved) + SUM(needs_improvement) > 0
                        THEN CAST(
                            SUM(helpful) + SUM(resolved) - SUM(needs_improvement)
                            AS REAL
                        ) / (SUM(helpful) + SUM(resolved) + SUM(needs_improvement))
                        ELSE NULL
                    END AS average_score,
                    CASE
                        WHEN SUM(helpful) + SUM(resolved) > SUM(needs_improvement)
                        THEN 1
                        ELSE 0
                    END AS legacy_positive,
                    CASE
                        WHEN SUM(needs_improvement) > SUM(helpful) + SUM(resolved)
                        THEN 1
                        ELSE 0
                    END AS legacy_negative
                FROM actor_turn_feedback
                GROUP BY turn_id
            )
        `;
        return { normalized, values, cte };
    }

    querySummary(filters = {}) {
        this._assertOpen();
        const { cte, values } = this._analyticsSql(filters);
        const row = this.db.prepare(`
            ${cte}
            SELECT
                COUNT(*) AS total_turns,
                SUM(CASE WHEN tf.turn_id IS NOT NULL THEN 1 ELSE 0 END) AS rated_turns,
                COALESCE(SUM(tf.votes), 0) AS total_votes,
                (SELECT COUNT(DISTINCT ef_participant.actor_hash)
                 FROM effective_feedback ef_participant) AS total_participants,
                SUM(COALESCE(tf.legacy_positive, 0)) AS positive_turns,
                SUM(COALESCE(tf.legacy_negative, 0)) AS negative_turns,
                SUM(CASE WHEN COALESCE(tf.resolved_count, 0) > 0 THEN 1 ELSE 0 END)
                    AS resolved_turns,
                SUM(CASE WHEN COALESCE(tf.quality_votes, 0) > 0 THEN 1 ELSE 0 END)
                    AS quality_rated_turns,
                SUM(CASE WHEN COALESCE(tf.resolved_count, 0) > 0 THEN 1 ELSE 0 END)
                    AS outcome_rated_turns,
                COALESCE(SUM(tf.quality_votes), 0) AS quality_votes,
                COALESCE(SUM(tf.helpful_count), 0) AS helpful_votes,
                COALESCE(SUM(tf.satisfied_count), 0) AS satisfied_votes,
                COALESCE(SUM(tf.needs_improvement_count), 0) AS needs_improvement_votes,
                COALESCE(SUM(tf.resolved_count), 0) AS community_resolved_votes,
                SUM(CASE WHEN ft.requester_actor_hash IS NOT NULL THEN 1 ELSE 0 END)
                    AS requester_identified_turns,
                SUM(COALESCE(tf.requester_resolved, 0)) AS requester_resolved_turns
            FROM filtered_turns ft
            LEFT JOIN turn_feedback tf ON tf.turn_id = ft.turn_id
        `).get(...values);
        const totalTurns = numberFromSqlite(row.total_turns);
        const ratedTurns = numberFromSqlite(row.rated_turns);
        const positiveTurns = numberFromSqlite(row.positive_turns);
        const negativeTurns = numberFromSqlite(row.negative_turns);
        const resolvedTurns = numberFromSqlite(row.resolved_turns);
        const qualityVotes = numberFromSqlite(row.quality_votes);
        const helpfulVotes = numberFromSqlite(row.helpful_votes);
        const satisfiedVotes = numberFromSqlite(row.satisfied_votes);
        const needsImprovementVotes = numberFromSqlite(row.needs_improvement_votes);
        const requesterIdentifiedTurns = numberFromSqlite(row.requester_identified_turns);
        const requesterResolvedTurns = numberFromSqlite(row.requester_resolved_turns);
        return {
            totalTurns,
            ratedTurns,
            totalVotes: numberFromSqlite(row.total_votes),
            positiveTurns,
            negativeTurns,
            resolvedTurns,
            qualityRatedTurns: numberFromSqlite(row.quality_rated_turns),
            outcomeRatedTurns: numberFromSqlite(row.outcome_rated_turns),
            totalParticipants: numberFromSqlite(row.total_participants),
            actorTurnParticipations: numberFromSqlite(row.total_votes),
            totalDimensionSelections: qualityVotes,
            qualityVotes,
            helpfulVotes,
            satisfiedVotes,
            needsImprovementVotes,
            communityResolvedVotes: numberFromSqlite(row.community_resolved_votes),
            requesterIdentifiedTurns,
            requesterResolvedTurns,
            feedbackCoverage: totalTurns ? ratedTurns / totalTurns : 0,
            positiveRate: ratedTurns ? positiveTurns / ratedTurns : 0,
            needsImprovementRate: ratedTurns ? negativeTurns / ratedTurns : 0,
            resolvedRate: ratedTurns ? resolvedTurns / ratedTurns : 0,
            helpfulRate: qualityVotes ? helpfulVotes / qualityVotes : 0,
            satisfiedRate: qualityVotes ? satisfiedVotes / qualityVotes : 0,
            requesterResolvedRate: requesterIdentifiedTurns
                ? requesterResolvedTurns / requesterIdentifiedTurns
                : 0,
            requesterResolutionCoverage: totalTurns
                ? requesterResolvedTurns / totalTurns
                : 0,
        };
    }

    queryTrends(filters = {}) {
        this._assertOpen();
        const { cte, values } = this._analyticsSql(filters);
        return this.db.prepare(`
            ${cte}
            SELECT
                strftime('%Y-%m-%d', COALESCE(ft.completed_at_ms, ft.started_at_ms) / 1000, 'unixepoch') AS day,
                COUNT(*) AS total_turns,
                SUM(CASE WHEN tf.turn_id IS NOT NULL THEN 1 ELSE 0 END) AS rated_turns,
                SUM(COALESCE(tf.legacy_positive, 0)) AS positive_turns,
                SUM(COALESCE(tf.legacy_negative, 0)) AS negative_turns,
                SUM(CASE WHEN COALESCE(tf.resolved_count, 0) > 0 THEN 1 ELSE 0 END)
                    AS resolved_turns,
                COALESCE(SUM(tf.quality_votes), 0) AS quality_votes,
                COALESCE(SUM(tf.helpful_count), 0) AS helpful_votes,
                COALESCE(SUM(tf.satisfied_count), 0) AS satisfied_votes,
                COALESCE(SUM(tf.needs_improvement_count), 0) AS needs_improvement_votes,
                COALESCE(SUM(tf.resolved_count), 0) AS community_resolved_votes,
                SUM(COALESCE(tf.requester_resolved, 0)) AS requester_resolved_turns
            FROM filtered_turns ft
            LEFT JOIN turn_feedback tf ON tf.turn_id = ft.turn_id
            GROUP BY day
            ORDER BY day ASC
        `).all(...values).map((row) => ({
            day: row.day,
            totalTurns: numberFromSqlite(row.total_turns),
            ratedTurns: numberFromSqlite(row.rated_turns),
            positiveTurns: numberFromSqlite(row.positive_turns),
            negativeTurns: numberFromSqlite(row.negative_turns),
            resolvedTurns: numberFromSqlite(row.resolved_turns),
            qualityVotes: numberFromSqlite(row.quality_votes),
            helpfulVotes: numberFromSqlite(row.helpful_votes),
            satisfiedVotes: numberFromSqlite(row.satisfied_votes),
            needsImprovementVotes: numberFromSqlite(row.needs_improvement_votes),
            communityResolvedVotes: numberFromSqlite(row.community_resolved_votes),
            requesterResolvedTurns: numberFromSqlite(row.requester_resolved_turns),
            helpfulRate: numberFromSqlite(row.quality_votes)
                ? numberFromSqlite(row.helpful_votes) / numberFromSqlite(row.quality_votes)
                : 0,
            satisfiedRate: numberFromSqlite(row.quality_votes)
                ? numberFromSqlite(row.satisfied_votes) / numberFromSqlite(row.quality_votes)
                : 0,
        }));
    }

    queryAgents(filters = {}) {
        this._assertOpen();
        const { cte, values } = this._analyticsSql(filters);
        return this.db.prepare(`
            ${cte}
            SELECT
                COALESCE(ft.agent_id, 'unknown') AS agent_id,
                COUNT(*) AS total_turns,
                SUM(CASE WHEN tf.turn_id IS NOT NULL THEN 1 ELSE 0 END) AS rated_turns,
                SUM(COALESCE(tf.legacy_positive, 0)) AS positive_turns,
                SUM(COALESCE(tf.legacy_negative, 0)) AS negative_turns,
                SUM(CASE WHEN COALESCE(tf.resolved_count, 0) > 0 THEN 1 ELSE 0 END)
                    AS resolved_turns,
                (
                    SELECT COUNT(DISTINCT ef_participant.actor_hash)
                    FROM effective_feedback ef_participant
                    JOIN filtered_turns ft_participant
                      ON ft_participant.turn_id = ef_participant.turn_id
                    WHERE COALESCE(ft_participant.agent_id, 'unknown') =
                          COALESCE(ft.agent_id, 'unknown')
                ) AS participants,
                COALESCE(SUM(tf.votes), 0) AS actor_turn_participations,
                COALESCE(SUM(tf.quality_votes), 0) AS quality_votes,
                COALESCE(SUM(tf.helpful_count), 0) AS helpful_votes,
                COALESCE(SUM(tf.satisfied_count), 0) AS satisfied_votes,
                COALESCE(SUM(tf.needs_improvement_count), 0) AS needs_improvement_votes,
                COALESCE(SUM(tf.resolved_count), 0) AS community_resolved_votes,
                SUM(CASE WHEN ft.requester_actor_hash IS NOT NULL THEN 1 ELSE 0 END)
                    AS requester_identified_turns,
                SUM(COALESCE(tf.requester_resolved, 0)) AS requester_resolved_turns
            FROM filtered_turns ft
            LEFT JOIN turn_feedback tf ON tf.turn_id = ft.turn_id
            GROUP BY COALESCE(ft.agent_id, 'unknown')
            ORDER BY rated_turns DESC, total_turns DESC, agent_id ASC
        `).all(...values).map((row) => {
            const ratedTurns = numberFromSqlite(row.rated_turns);
            const positiveTurns = numberFromSqlite(row.positive_turns);
            const qualityVotes = numberFromSqlite(row.quality_votes);
            const helpfulVotes = numberFromSqlite(row.helpful_votes);
            const satisfiedVotes = numberFromSqlite(row.satisfied_votes);
            const requesterIdentifiedTurns = numberFromSqlite(row.requester_identified_turns);
            const requesterResolvedTurns = numberFromSqlite(row.requester_resolved_turns);
            return {
                agentId: row.agent_id,
                totalTurns: numberFromSqlite(row.total_turns),
                ratedTurns,
                positiveTurns,
                negativeTurns: numberFromSqlite(row.negative_turns),
                resolvedTurns: numberFromSqlite(row.resolved_turns),
                positiveRate: ratedTurns ? positiveTurns / ratedTurns : 0,
                participants: numberFromSqlite(row.participants),
                actorTurnParticipations: numberFromSqlite(row.actor_turn_participations),
                qualityVotes,
                helpfulVotes,
                satisfiedVotes,
                needsImprovementVotes: numberFromSqlite(row.needs_improvement_votes),
                communityResolvedVotes: numberFromSqlite(row.community_resolved_votes),
                requesterIdentifiedTurns,
                requesterResolvedTurns,
                helpfulRate: qualityVotes ? helpfulVotes / qualityVotes : 0,
                satisfiedRate: qualityVotes ? satisfiedVotes / qualityVotes : 0,
                requesterResolvedRate: requesterIdentifiedTurns
                    ? requesterResolvedTurns / requesterIdentifiedTurns
                    : 0,
            };
        });
    }

    querySkills(filters = {}) {
        this._assertOpen();
        const { cte, values, normalized } = this._analyticsSql(filters);
        const skillClause = normalized.skill !== undefined
            ? "WHERE ds.skill_key = ? OR ds.skill_name = ?"
            : "";
        const skillValues = normalized.skill !== undefined
            ? [...values, normalized.skill, normalized.skill]
            : values;
        return this.db.prepare(`
            ${cte},
            distinct_skills AS (
                SELECT DISTINCT turn_id, skill_key, skill_name
                FROM turn_skill_events
            )
            SELECT
                ds.skill_key,
                ds.skill_name,
                COUNT(DISTINCT ds.turn_id) AS total_turns,
                COUNT(DISTINCT CASE WHEN tf.turn_id IS NOT NULL THEN ds.turn_id END) AS rated_turns,
                COUNT(DISTINCT CASE WHEN tf.legacy_positive = 1 THEN ds.turn_id END)
                    AS positive_turns,
                COUNT(DISTINCT CASE WHEN tf.legacy_negative = 1 THEN ds.turn_id END)
                    AS negative_turns,
                COUNT(DISTINCT CASE WHEN tf.resolved_count > 0 THEN ds.turn_id END)
                    AS resolved_turns,
                (
                    SELECT COUNT(DISTINCT ef_participant.actor_hash)
                    FROM effective_feedback ef_participant
                    JOIN distinct_skills ds_participant
                      ON ds_participant.turn_id = ef_participant.turn_id
                    WHERE ds_participant.skill_key = ds.skill_key
                      AND ds_participant.skill_name = ds.skill_name
                ) AS participants,
                COALESCE(SUM(tf.votes), 0) AS actor_turn_participations,
                COALESCE(SUM(tf.quality_votes), 0) AS quality_votes,
                COALESCE(SUM(tf.helpful_count), 0) AS helpful_votes,
                COALESCE(SUM(tf.satisfied_count), 0) AS satisfied_votes,
                COALESCE(SUM(tf.needs_improvement_count), 0) AS needs_improvement_votes,
                COALESCE(SUM(tf.resolved_count), 0) AS community_resolved_votes,
                SUM(CASE WHEN ft.requester_actor_hash IS NOT NULL THEN 1 ELSE 0 END)
                    AS requester_identified_turns,
                COALESCE(SUM(tf.requester_resolved), 0) AS requester_resolved_turns
            FROM distinct_skills ds
            JOIN filtered_turns ft ON ft.turn_id = ds.turn_id
            LEFT JOIN turn_feedback tf ON tf.turn_id = ds.turn_id
            ${skillClause}
            GROUP BY ds.skill_key, ds.skill_name
            ORDER BY rated_turns DESC, total_turns DESC, ds.skill_key ASC
        `).all(...skillValues).map((row) => {
            const ratedTurns = numberFromSqlite(row.rated_turns);
            const positiveTurns = numberFromSqlite(row.positive_turns);
            const qualityVotes = numberFromSqlite(row.quality_votes);
            const helpfulVotes = numberFromSqlite(row.helpful_votes);
            const satisfiedVotes = numberFromSqlite(row.satisfied_votes);
            const requesterIdentifiedTurns = numberFromSqlite(row.requester_identified_turns);
            const requesterResolvedTurns = numberFromSqlite(row.requester_resolved_turns);
            return {
                skillKey: row.skill_key,
                skillName: row.skill_name,
                totalTurns: numberFromSqlite(row.total_turns),
                ratedTurns,
                positiveTurns,
                negativeTurns: numberFromSqlite(row.negative_turns),
                resolvedTurns: numberFromSqlite(row.resolved_turns),
                positiveRate: ratedTurns ? positiveTurns / ratedTurns : 0,
                participants: numberFromSqlite(row.participants),
                actorTurnParticipations: numberFromSqlite(row.actor_turn_participations),
                qualityVotes,
                helpfulVotes,
                satisfiedVotes,
                needsImprovementVotes: numberFromSqlite(row.needs_improvement_votes),
                communityResolvedVotes: numberFromSqlite(row.community_resolved_votes),
                requesterIdentifiedTurns,
                requesterResolvedTurns,
                helpfulRate: qualityVotes ? helpfulVotes / qualityVotes : 0,
                satisfiedRate: qualityVotes ? satisfiedVotes / qualityVotes : 0,
                requesterResolvedRate: requesterIdentifiedTurns
                    ? requesterResolvedTurns / requesterIdentifiedTurns
                    : 0,
            };
        });
    }

    queryReasons(filters = {}) {
        this._assertOpen();
        const { cte, values } = this._analyticsSql(filters);
        return this.db.prepare(`
            ${cte}
            SELECT ef.reason_code, COUNT(*) AS votes, COUNT(DISTINCT ef.turn_id) AS turns
            FROM effective_feedback ef
            WHERE ef.canonical_signal = 'needs_improvement'
              AND ef.reason_code IS NOT NULL
            GROUP BY ef.reason_code
            ORDER BY votes DESC, ef.reason_code ASC
        `).all(...values).map((row) => ({
            reason: row.reason_code,
            votes: numberFromSqlite(row.votes),
            turns: numberFromSqlite(row.turns),
        }));
    }

    queryRecent(filters = {}) {
        this._assertOpen();
        const { cte, values, normalized } = this._analyticsSql(filters);
        return this.db.prepare(`
            ${cte}
            SELECT
                ft.turn_id, ft.account_id, ft.chat_id, ft.thread_id,
                ft.agent_id, ft.prompt_message_id, ft.primary_answer_message_id,
                ft.completed_at_ms, ft.prompt_preview, ft.answer_preview,
                ft.content_truncated, tf.votes, tf.average_score,
                tf.helpful_count, tf.needs_improvement_count, tf.quality_votes,
                tf.resolved_count, tf.requester_resolved
            FROM filtered_turns ft
            LEFT JOIN turn_feedback tf ON tf.turn_id = ft.turn_id
            ORDER BY
                CASE WHEN tf.average_score < 0 THEN 0
                     WHEN tf.average_score IS NOT NULL THEN 1
                     ELSE 2 END,
                COALESCE(ft.completed_at_ms, ft.started_at_ms) DESC
            LIMIT ?
        `).all(...values, normalized.limit).map((row) => ({
            turnId: row.turn_id,
            accountId: row.account_id,
            chatId: row.chat_id,
            threadId: row.thread_id,
            agentId: row.agent_id,
            promptMessageId: row.prompt_message_id,
            answerMessageId: row.primary_answer_message_id,
            completedAtMs: row.completed_at_ms,
            promptPreview: row.prompt_preview,
            answerPreview: row.answer_preview,
            contentTruncated: row.content_truncated === 1,
            votes: numberFromSqlite(row.votes),
            averageScore: row.average_score == null ? null : Number(row.average_score),
            helpfulCount: numberFromSqlite(row.helpful_count),
            needsImprovementCount: numberFromSqlite(row.needs_improvement_count),
            qualityVotes: numberFromSqlite(row.quality_votes),
            resolvedCount: numberFromSqlite(row.resolved_count),
            requesterResolved: row.requester_resolved === 1,
            resolved: row.requester_resolved === 1,
        }));
    }

    prune(options = {}) {
        this._assertOpen();
        if (!this.cleanupEnabled) return {
            profilesDeleted: 0, displayRefsDeleted: 0, contentCleared: 0, turnsDeleted: 0,
        };
        const now = normalizeTimestamp(options.nowMs);
        const retentionDays = clampInteger(options.retentionDays, this.retentionDays, 1, 3650);
        const contentRetentionDays = clampInteger(
            options.contentRetentionDays,
            this.contentRetentionDays,
            1,
            3650,
        );
        const turnCutoff = now - retentionDays * 86400000;
        const contentCutoff = now - contentRetentionDays * 86400000;
        return this._transaction(() => {
            const profiles = this.db.prepare(`
                DELETE FROM feedback_actor_profiles WHERE expires_at_ms < ?
            `).run(now);
            const displayRefs = this.db.prepare(`
                DELETE FROM feedback_turn_actor_display_refs
                WHERE expires_at_ms < ?
            `).run(now);
            const content = contentRetentionDays < retentionDays
                ? this.db.prepare(`
                    UPDATE turns
                    SET prompt_preview = NULL, answer_preview = NULL, updated_at_ms = ?
                    WHERE COALESCE(completed_at_ms, started_at_ms) < ?
                      AND (prompt_preview IS NOT NULL OR answer_preview IS NOT NULL)
                `).run(now, contentCutoff)
                : { changes: 0 };
            const turns = this.db.prepare(`
                DELETE FROM turns
                WHERE COALESCE(completed_at_ms, started_at_ms) < ?
            `).run(turnCutoff);
            return {
                profilesDeleted: numberFromSqlite(profiles.changes),
                displayRefsDeleted: numberFromSqlite(displayRefs.changes),
                contentCleared: numberFromSqlite(content.changes),
                turnsDeleted: numberFromSqlite(turns.changes),
            };
        });
    }

    _maybePrune(nowMs = Date.now()) {
        if (!this.cleanupEnabled) return false;
        const now = normalizeTimestamp(nowMs);
        if (now - this.lastPrunedAtMs < this.pruneIntervalMs)
            return false;
        this.lastPrunedAtMs = now;
        try {
            this.prune({
                nowMs: now,
                retentionDays: this.retentionDays,
                contentRetentionDays: this.contentRetentionDays,
            });
            return true;
        }
        catch (error) {
            // Allow the next draft to retry instead of suppressing maintenance
            // for a full interval after a transient SQLite failure.
            this.lastPrunedAtMs = 0;
            throw error;
        }
    }

    close() {
        if (this.closed)
            return false;
        try {
            this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        }
        catch {
            // Closing the handle is still the correct fail-safe behavior.
        }
        this.db.close();
        this.closed = true;
        return true;
    }
}

function createFeedbackStore(options) {
    return new FeedbackStore(options);
}

function resolveStateDir(params = {}) {
    const explicit = optionalString(params.stateDir, 8192);
    if (explicit)
        return path.resolve(explicit);
    const runtimeStateDir = params.runtime?.state?.resolveStateDir?.();
    if (runtimeStateDir)
        return path.resolve(String(runtimeStateDir));
    if (process.env.OPENCLAW_STATE_DIR)
        return path.resolve(process.env.OPENCLAW_STATE_DIR);
    throw new FeedbackStoreError("state_dir_required", "stateDir is required for feedback storage");
}

function resolveDatabasePath(params, config) {
    const configured = config.storage.path;
    if (path.isAbsolute(configured))
        return configured;
    return path.resolve(resolveStateDir(params), configured);
}

function getFeedbackStore(params = {}) {
    if (params.store)
        return params.store;
    const config = params.feedbackConfig !== undefined
        ? normalizeProvidedFeedbackConfig(params.feedbackConfig)
        : resolveFeedbackConfig(params.cfg, params.accountId);
    if (!config.enabled)
        return null;
    const databasePath = resolveDatabasePath(params, config);
    const existing = STORE_CACHE.get(databasePath);
    if (existing && !existing.closed) {
        existing.cleanupEnabled = config.storage.cleanupEnabled;
        existing.retentionDays = config.storage.retentionDays;
        existing.contentRetentionDays = config.storage.contentRetentionDays;
        return existing;
    }
    const store = createFeedbackStore({
        databasePath,
        contentMode: config.storage.contentMode,
        maxPromptChars: config.storage.maxPromptChars,
        maxAnswerChars: config.storage.maxAnswerChars,
        actorHashSalt: params.actorHashSalt,
        cleanupEnabled: config.storage.cleanupEnabled,
        retentionDays: config.storage.retentionDays,
        contentRetentionDays: config.storage.contentRetentionDays,
        profileRetentionDays: config.identity.retentionDays,
        identityDisplay: config.identity.display,
        maxVisibleNames: config.identity.maxVisibleNames,
        pruneIntervalMs: params.pruneIntervalMs,
    });
    STORE_CACHE.set(databasePath, store);
    return store;
}

function withAccountResolvedFeedbackConfig(params) {
    if (!isObject(params?.cfg?.channels?.feishu))
        return params;
    return {
        ...params,
        feedbackConfig: resolveFeedbackConfig(params.cfg, params.accountId),
    };
}

function registerFeedbackTurn(params) {
    const resolvedParams = withAccountResolvedFeedbackConfig(params);
    const store = getFeedbackStore(resolvedParams);
    return store ? store.registerTurn(resolvedParams) : null;
}

function finalizeFeedbackTurn(params) {
    const resolvedParams = withAccountResolvedFeedbackConfig(params);
    const store = getFeedbackStore(resolvedParams);
    return store ? store.finalizeTurn(resolvedParams) : null;
}

function feedbackConfigFromParams(params) {
    if (params.feedbackConfig !== undefined) {
        return normalizeProvidedFeedbackConfig(params.feedbackConfig);
    }
    if (params.cfg !== undefined) {
        return resolveFeedbackConfig(params.cfg, params.accountId);
    }
    return null;
}

function upsertFeedbackActorProfile(params) {
    const config = feedbackConfigFromParams(params);
    if (config && (!config.enabled || config.identity.display === "none"))
        return null;
    const store = getFeedbackStore(params);
    if (!store)
        return null;
    return store.upsertActorProfile({
        ...params,
        retentionDays: params.retentionDays ?? config?.identity.retentionDays,
    });
}

function queryFeedbackTurnAggregate(params) {
    const config = feedbackConfigFromParams(params);
    const store = getFeedbackStore(params);
    if (!store)
        return null;
    return store.queryTurnFeedbackAggregate({
        ...params,
        identityDisplay: params.identityDisplay ?? config?.identity.display,
        maxVisibleNames: params.maxVisibleNames ?? config?.identity.maxVisibleNames,
    });
}

function reserveFeedbackCardSequence(params) {
    const resolvedParams = withAccountResolvedFeedbackConfig(params);
    const store = getFeedbackStore(resolvedParams);
    return store ? store.reserveCardSequence(resolvedParams) : null;
}

function recordFeedbackSelection(params) {
    const config = feedbackConfigFromParams(params);
    const store = getFeedbackStore(params);
    if (!store)
        return null;
    try {
        return store.recordFeedbackSelection({
            ...params,
            identityDisplay: params.identityDisplay ?? config?.identity.display,
            identityRetentionDays: params.identityRetentionDays ??
                config?.identity.retentionDays,
        });
    }
    catch (error) {
        if (error?.code === "turn_not_found" || error?.code === "turn_context_mismatch") {
            return {
                accepted: false,
                duplicate: false,
                reason: error.code,
                turnId: params.turnId ?? null,
                current: null,
            };
        }
        throw error;
    }
}

function tryRecordReactionFeedback(params) {
    try {
        const config = params.feedbackConfig !== undefined
            ? normalizeProvidedFeedbackConfig(params.feedbackConfig)
            : resolveFeedbackConfig(params.cfg, params.accountId);
        if (!config.enabled || !config.reactions.enabled) {
            return { handled: false, accepted: false, recorded: false, reason: "disabled" };
        }
        const store = getFeedbackStore({ ...params, feedbackConfig: config });
        if (!store)
            return { handled: false, accepted: false, recorded: false, reason: "disabled" };
        const event = isObject(params.event) ? params.event : {};
        const result = store.recordReactionFeedback({
            ...params,
            messageId: params.messageId ?? event.message_id,
            chatId: params.chatId ?? event.chat_id,
            actorOpenId: params.actorOpenId ?? params.actorId ?? event.user_id?.open_id,
            actorIdType: params.actorIdType ??
                (event.user_id?.open_id ? "open_id" : "user_id"),
            identityDisplay: params.identityDisplay ?? config.identity.display,
            identityRetentionDays: params.identityRetentionDays ??
                config.identity.retentionDays,
            emojiType: params.emojiType ?? event.reaction_type?.emoji_type,
            action: params.action ?? event.action ?? "created",
            occurredAtMs: params.occurredAtMs ?? params.occurredAt ?? event.action_time,
            providerEventId: params.providerEventId ??
                event.event_id ??
                event.reaction_id,
            signalMap: config.reactions.signalMap,
        });
        const accepted = result.accepted === true || result.duplicate === true;
        return {
            ...result,
            handled: accepted,
            accepted,
        };
    }
    catch (error) {
        params.logger?.warn?.(`feedback reaction was not recorded: ${error?.code ?? "store_error"}`);
        return {
            handled: false,
            accepted: false,
            recorded: false,
            reason: error?.code ?? "store_error",
        };
    }
}

function recordSkillUsedEvent(event, options = {}, privateData = {}) {
    const logger = options.logger;
    try {
        const candidates = options.store
            ? [options.store]
            : options.cfg
                ? [getFeedbackStore({
                    ...options,
                    accountId: options.accountId,
                    feedbackConfig: options.feedbackConfig,
                })].filter(Boolean)
                : [...STORE_CACHE.values()].filter((store) => !store.closed);
        for (const store of candidates) {
            const result = store.recordSkillUsedEvent({
                ...event,
                skillFile: options.skillFile ??
                    options.privateData?.skillUsage?.skillFile ??
                    privateData?.skillUsage?.skillFile ??
                    event?.skillFile,
            });
            if (result.recorded || result.reason !== "turn_not_found")
                return result;
        }
        return { recorded: false, reason: "turn_not_found" };
    }
    catch (error) {
        logger?.warn?.(`feedback skill event was not recorded: ${error?.code ?? "store_error"}`);
        return { recorded: false, reason: error?.code ?? "store_error" };
    }
}

function closeFeedbackStores() {
    let closed = 0;
    for (const store of STORE_CACHE.values()) {
        if (store.close())
            closed += 1;
    }
    STORE_CACHE.clear();
    return closed;
}


export {
  DEFAULT_DASHBOARD_PATH,
  DEFAULT_DATABASE_RELATIVE_PATH,
  DEFAULT_PRUNE_INTERVAL_MS,
  DEFAULT_PROFILE_RETENTION_DAYS,
  DEFAULT_REACTION_MAP,
  FeedbackStore,
  FeedbackStoreError,
  SCHEMA_VERSION,
  SIGNAL_SCORES,
  VALID_REASONS,
  VALID_SIGNALS,
  closeFeedbackStores,
  createFeedbackStore,
  finalizeFeedbackTurn,
  getFeedbackStore,
  queryFeedbackTurnAggregate,
  reserveFeedbackCardSequence,
  recordFeedbackSelection,
  recordSkillUsedEvent,
  registerFeedbackTurn,
  resolveFeedbackConfig,
  tryRecordReactionFeedback,
  upsertFeedbackActorProfile,
};
