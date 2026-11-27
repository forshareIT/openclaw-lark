// @ts-nocheck
import * as __m3 from './reason-catalog.js';
import * as __m4 from './portal-taxonomy.js';
import * as __m5 from './portal-collaboration.js';

import { randomUUID, createHash } from 'node:crypto';
import { REASONS, BUSINESS_TAGS } from './portal-model.js';
const LEGACY_REASONS = new Set(['accuracy', 'off_topic', 'incomplete', 'no_evidence', 'unclear', 'other']);
const SIGNALS = new Set(['helpful', 'resolved', 'needs_improvement']);
const EXTRA_FIELDS = ['custom_reasons', 'business_tags', 'correction_verified'];
function legacyPayload(payload) {
    return Object.fromEntries(Object.entries(payload).filter(([key]) => !EXTRA_FIELDS.includes(key)));
}

class PortalError extends Error {
    constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
function text(value, limit, trim = true) {
    if (typeof value !== 'string' || value.length > limit || /\u0000/.test(value))
        throw new PortalError('invalid_field');
    return trim ? value.trim() : value;
}
function strings(value, count, limit) {
    if (!Array.isArray(value) || value.length > count) throw new PortalError('invalid_field');
    return [...new Set(value.map(item => text(item, limit)).filter(Boolean))];
}
function normalizeDetails(value, { historical = false, knownReasons = new Set(Object.keys(REASONS)) } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PortalError('invalid_body');
    const allowed = new Set(['signal', 'reasons', 'custom_tags', 'comment', 'case_links', 'expected_answer', 'human_resolution', ...EXTRA_FIELDS]);
    if (Object.keys(value).some(key => !allowed.has(key))) throw new PortalError('invalid_field');
    const signal = value.signal === undefined || value.signal === null || value.signal === '' ? null : value.signal;
    if (signal !== null && !SIGNALS.has(signal)) throw new PortalError('invalid_signal');
    const reasons = strings(value.reasons ?? [], 20, 64).sort();
    if (reasons.some(code => !/^[a-z][a-z0-9_]{0,63}$/.test(code) || !historical && !knownReasons.has(code))) throw new PortalError('invalid_reason');
    const caseLinks = strings(value.case_links ?? [], 8, 2048);
    for (const link of caseLinks) {
        if (/^https?:/i.test(link)) {
            let url;
            try { url = new URL(link); } catch { throw new PortalError('invalid_case_link'); }
            if (url.protocol !== 'https:' || url.username || url.password) throw new PortalError('invalid_case_link');
        } else if (!/^[\p{L}\p{N}_:#./-]{1,128}$/u.test(link)) throw new PortalError('invalid_case_link');
    }
    const business = strings(value.business_tags ?? [], 11, 32).sort();
    if (business.some(code => !Object.hasOwn(BUSINESS_TAGS, code)) ||
        value.correction_verified !== undefined && typeof value.correction_verified !== 'boolean')
        throw new PortalError('invalid_field');
    return { signal, reasons, custom_tags: strings(value.custom_tags ?? [], 8, 60),
        comment: text(value.comment ?? '', 4000, false), case_links: caseLinks,
        expected_answer: text(value.expected_answer ?? '', 20000, false),
        human_resolution: text(value.human_resolution ?? '', 20000, false),
        custom_reasons: strings(value.custom_reasons ?? [], 8, 60), business_tags: business,
        correction_verified: value.correction_verified ?? false };
}

class PortalStore {
    constructor(store, { identityDisplayForAccount = () => store.identityDisplay, reasonCatalog } = {}) {
        this.store = store;
        this.db = store.db;
        this.identityDisplayForAccount = identityDisplayForAccount;
        // Additive tables deliberately keep PRAGMA user_version=1. Old writers
        // can reopen this database; their normal turn retention also applies.
        this.store._transaction(() => this.db.exec(`
          CREATE TABLE IF NOT EXISTS feedback_details (
            detail_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
            actor_hash TEXT NOT NULL, revision INTEGER NOT NULL, payload_json TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
            UNIQUE(turn_id, actor_hash));
          CREATE TABLE IF NOT EXISTS feedback_detail_revisions (
            event_id TEXT PRIMARY KEY, detail_id TEXT NOT NULL REFERENCES feedback_details(detail_id) ON DELETE CASCADE,
            turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE, actor_hash TEXT NOT NULL,
            revision INTEGER NOT NULL, payload_json TEXT NOT NULL, target_json TEXT NOT NULL, rating_event_id TEXT,
            idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL,
            origin TEXT NOT NULL CHECK(origin='h5'), UNIQUE(detail_id, revision),
            UNIQUE(turn_id, actor_hash, idempotency_key));
          CREATE INDEX IF NOT EXISTS feedback_detail_turn ON feedback_detail_revisions(turn_id, occurred_at_ms);
          CREATE TABLE IF NOT EXISTS feedback_detail_extensions (
            detail_id TEXT PRIMARY KEY REFERENCES feedback_details(detail_id) ON DELETE CASCADE,
            payload_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_native_primary_reason (
            detail_id TEXT PRIMARY KEY REFERENCES feedback_details(detail_id) ON DELETE CASCADE,
            reason TEXT);
          CREATE TABLE IF NOT EXISTS feedback_detail_v2_revisions (
            event_id TEXT PRIMARY KEY, detail_id TEXT NOT NULL REFERENCES feedback_details(detail_id) ON DELETE CASCADE,
            turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE, actor_hash TEXT NOT NULL,
            revision INTEGER NOT NULL, payload_json TEXT NOT NULL, target_json TEXT NOT NULL, rating_event_id TEXT,
            idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL,
            origin TEXT NOT NULL CHECK(origin IN ('h5','card')), UNIQUE(detail_id, revision),
            UNIQUE(turn_id, actor_hash, idempotency_key));
          CREATE INDEX IF NOT EXISTS feedback_detail_v2_turn ON feedback_detail_v2_revisions(turn_id, occurred_at_ms);
        `));
        this.store._transaction(() => {
            this.catalog = new (__m3.ReasonCatalog)(this.db,reasonCatalog);
            this.taxonomy = new (__m4.BusinessTaxonomy)(this.db);
        });
    }
    target(turnId) {
        const turn = this.store.getTurn(turnId);
        if (!turn || !turn.primary_answer_message_id) throw new PortalError('target_not_found', 404);
        return turn;
    }
    read(turnId, actorOpenId) {
        const turn = this.target(turnId);
        const actor = this.store.hashActor(turn.account_id, actorOpenId);
        const row = this.db.prepare('SELECT * FROM feedback_details WHERE turn_id=? AND actor_hash=?').get(turnId, actor);
        const rating = this.store._currentFeedback(turnId, actor, 'card');
        const aggregate = this.store.queryTurnFeedbackAggregate({ turnId, accountId: turn.account_id,
            chatId: turn.chat_id, messageId: turn.primary_answer_message_id, actorOpenId });
        const extra = row && this.db.prepare('SELECT payload_json FROM feedback_detail_extensions WHERE detail_id=?').get(row.detail_id);
        let payload = normalizeDetails(row ? { ...JSON.parse(row.payload_json), ...(extra ? JSON.parse(extra.payload_json) : {}) } : {
            reasons: rating?.signal === 'needs_improvement' && rating.reason_code ? [rating.reason_code] : [] }, { historical:true });
        const decoded = this.catalog.decode(payload,row ? this.catalog.state(row.detail_id) : []);
        const business = this.taxonomy.decode(decoded.payload,row ? this.taxonomy.state(row.detail_id) : []);
        payload = business.payload;
        if (row && payload.correction_verified) {
            const last = this.db.prepare('SELECT payload_json FROM feedback_detail_v2_revisions WHERE detail_id=? ORDER BY revision DESC LIMIT 1').get(row.detail_id);
            const verified = last ? JSON.parse(last.payload_json) : null;
            if (!verified || verified.expected_answer !== payload.expected_answer || verified.human_resolution !== payload.human_resolution)
                payload.correction_verified = false;
        }
        // An old card writer can run after rollback without touching detail
        // snapshots. Reflect its latest primary reason without erasing extras.
        if (row && rating?.signal === 'needs_improvement' && rating.reason_code && rating.updated_at_ms > row.updated_at_ms) {
            const primary = this.db.prepare('SELECT reason FROM feedback_native_primary_reason WHERE detail_id=?').get(row.detail_id);
            const previous = primary?.reason && payload.reasons.includes(primary.reason) ? primary.reason : payload.reasons.find(code => LEGACY_REASONS.has(code));
            payload.reasons = [...new Set([...payload.reasons.filter(code => code !== previous), rating.reason_code])].sort();
        }
        return { detail_id: row?.detail_id ?? null, revision: row?.revision ?? 0,
            payload, reason_labels: decoded.labels, business_labels: business.labels,
            current_signal: aggregate.viewer.selectedSignal, rating_event_id: rating?.latest_event_id ?? null,
            updated_at_ms: row?.updated_at_ms ?? null };
    }
    history(turnId, actorOpenId) {
        const turn = this.target(turnId);
        const actor = this.store.hashActor(turn.account_id, actorOpenId);
        const detail = this.db.prepare('SELECT detail_id FROM feedback_details WHERE turn_id=? AND actor_hash=?').get(turnId, actor);
        if (!detail) return [];
        return this.db.prepare(`SELECT event_id,revision,payload_json,occurred_at_ms,origin,1 extended FROM feedback_detail_v2_revisions
            WHERE detail_id=? UNION ALL
            SELECT event_id,revision,payload_json,occurred_at_ms,origin,0 extended FROM feedback_detail_revisions old
            WHERE detail_id=? AND NOT EXISTS(SELECT 1 FROM feedback_detail_v2_revisions newer WHERE newer.event_id=old.event_id)
            ORDER BY revision DESC LIMIT 31`).all(detail.detail_id, detail.detail_id)
            .map(row => {
                const raw = JSON.parse(row.payload_json);
                if (!row.extended) {
                    const previous = this.db.prepare('SELECT payload_json FROM feedback_detail_v2_revisions WHERE detail_id=? AND revision<? ORDER BY revision DESC LIMIT 1')
                        .get(detail.detail_id, row.revision);
                    if (previous) {
                        const extra = JSON.parse(previous.payload_json);
                        for (const key of EXTRA_FIELDS) raw[key] = extra[key];
                        if (extra.expected_answer !== raw.expected_answer || extra.human_resolution !== raw.human_resolution)
                            raw.correction_verified = false;
                    }
                }
                const rawPayload = normalizeDetails(raw,{historical:true});
                const reasonSnapshot = this.catalog.snapshot(row.event_id,detail.detail_id,row.revision);
                const decoded = this.catalog.decode(rawPayload,reasonSnapshot.selections);
                const business = this.taxonomy.decode(decoded.payload,this.taxonomy.snapshot(row.event_id,detail.detail_id,row.revision) ?? []);
                const payload = business.payload;
                const rating = this.db.prepare(`SELECT signal FROM feedback_events WHERE turn_id=? AND actor_hash=?
                    AND source='card' AND occurred_at_ms<=? ORDER BY occurred_at_ms DESC,ingested_at_ms DESC LIMIT 1`)
                    .get(turnId, actor, row.occurred_at_ms);
                return { event_id: row.event_id, revision: row.revision, payload, reason_labels:decoded.labels, business_labels:business.labels, catalog_version:reasonSnapshot.catalog_version,
                    effective_signal: rating?.signal ?? payload.signal, origin: row.origin,
                    occurred_at_ms: row.occurred_at_ms };
            });
    }
    save(turnId, actorOpenId, input, options = {}) {
        const turn = this.target(turnId);
        const actor = this.store.hashActor(turn.account_id, actorOpenId);
        if (!Number.isSafeInteger(input.revision) || input.revision < 0 ||
            typeof input.idempotency_key !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(input.idempotency_key))
            throw new PortalError('invalid_revision');
        const existingReasons = this.read(turnId,actorOpenId).payload.reasons;
        const requested = normalizeDetails(input.payload,{knownReasons:this.catalog.known(existingReasons)});
        const suppliedExtras = EXTRA_FIELDS.filter(key => Object.hasOwn(input.payload, key));
        const origin = options.origin === 'card' ? 'card' : 'h5';
        const requestHash = createHash('sha256').update(JSON.stringify({ payload: requested, suppliedExtras, revision: input.revision,
            rating_event_id: input.rating_event_id ?? null })).digest('hex');
        return this.store._transaction(() => {
            const replay = this.db.prepare(`SELECT * FROM feedback_detail_v2_revisions
                WHERE turn_id=? AND actor_hash=? AND idempotency_key=?`).get(turnId, actor, input.idempotency_key);
            if (replay) {
                if (replay.request_sha256 !== requestHash) throw new PortalError('idempotency_conflict', 409);
                return { detail_id: replay.detail_id, revision: replay.revision, event_id: replay.event_id, duplicate: true };
            }
            const oldReplay = this.db.prepare(`SELECT * FROM feedback_detail_revisions
                WHERE turn_id=? AND actor_hash=? AND idempotency_key=?`).get(turnId, actor, input.idempotency_key);
            if (oldReplay) {
                const oldHash = createHash('sha256').update(JSON.stringify({ payload: legacyPayload(requested), revision: input.revision,
                    rating_event_id: input.rating_event_id ?? null })).digest('hex');
                if (suppliedExtras.length || oldReplay.request_sha256 !== oldHash) throw new PortalError('idempotency_conflict', 409);
                return { detail_id: oldReplay.detail_id, revision: oldReplay.revision, event_id: oldReplay.event_id, duplicate: true };
            }
            const current = this.db.prepare('SELECT * FROM feedback_details WHERE turn_id=? AND actor_hash=?').get(turnId, actor);
            if ((current?.revision ?? 0) !== input.revision) throw new PortalError('revision_conflict', 409);
            const previous = this.read(turnId, actorOpenId);
            const payload = { ...requested };
            if (!options.allowRetired && payload.reasons.some(code => !this.catalog.active(code) && !previous.payload.reasons.includes(code))) throw new PortalError('invalid_reason');
            for (const key of EXTRA_FIELDS) if (!suppliedExtras.includes(key)) payload[key] = previous.payload[key];
            // Reuse an active catalog identity when an older client submits
            // the same human label as a free-form cause.
            const activeLabels = new Map(this.catalog.entries().filter(row => row.active)
                .map(row => [row.label.normalize('NFKC').toLocaleLowerCase(), row.code]));
            payload.custom_reasons = payload.custom_reasons.filter(label => {
                const code = activeLabels.get(label.normalize('NFKC').toLocaleLowerCase());
                if (!code) return true;
                payload.reasons = [...new Set([...payload.reasons, code])].sort();
                return false;
            });
            const projected = this.catalog.encode(payload);
            if (!projected) throw new PortalError('reason_selection_limit');
            const business = this.taxonomy.encode(projected.payload);
            const compatible = business.payload;
            const encoded = JSON.stringify(legacyPayload(compatible));
            const rating = this.store._currentFeedback(turnId, actor, 'card');
            const beforeReasons = current ? JSON.parse(current.payload_json).reasons :
                rating?.signal === 'needs_improvement' && rating.reason_code ? [rating.reason_code] : [];
            const reasonChanged = JSON.stringify(payload.reasons) !== JSON.stringify(beforeReasons) ||
                JSON.stringify(payload.custom_reasons) !== JSON.stringify(previous.payload.custom_reasons);
            const updateReason = !payload.signal && rating?.signal === 'needs_improvement' && reasonChanged;
            if ((payload.signal || updateReason) && (rating?.latest_event_id ?? null) !== (input.rating_event_id ?? null))
                throw new PortalError('rating_conflict', 409);
            const detailId = current?.detail_id ?? randomUUID();
            const eventId = randomUUID();
            const now = Date.now();
            // Same-actor writes are serialized by SQLite. Ensure a new explicit
            // vote sorts after earlier votes even in the same millisecond.
            const previousTime = this.db.prepare('SELECT MAX(occurred_at_ms) stamp FROM feedback_events WHERE turn_id=? AND actor_hash=?').get(turnId, actor).stamp;
            const occurred = Math.max(now, Number(previousTime ?? 0) + 1, Number(current?.updated_at_ms ?? 0) + 1);
            let ratingEventId = null;
            const selectedSignal = payload.signal || (updateReason ? rating.signal : null);
            const legacyReason = options.legacyReason ?? payload.reasons.find(r => LEGACY_REASONS.has(r)) ??
                (payload.custom_reasons.length || payload.reasons.length ? 'other' : undefined);
            if (selectedSignal && (rating?.signal !== selectedSignal ||
                (selectedSignal === 'needs_improvement' && rating?.reason_code !== (legacyReason ?? null)))) {
                // A portal rating is the same explicit user-selection dimension
                // as a card. The revision ledger retains its exact H5 origin.
                const result = this.store.recordFeedbackSelection({ turnId, accountId: turn.account_id,
                        chatId: turn.chat_id, messageId: turn.primary_answer_message_id, actorOpenId,
                        actorIdType: options.actorIdType ?? 'open_id', source: 'card', signal: selectedSignal,
                        reason: selectedSignal === 'needs_improvement' ? legacyReason : undefined,
                        allowUnspecifiedReason: true, occurredAtMs: occurred,
                        identityDisplay: this.identityDisplayForAccount(turn.account_id), idempotencyKey: origin + ':' + eventId });
                ratingEventId = result.eventId;
            }
            const revision = input.revision + 1;
            this.db.prepare(`INSERT INTO feedback_details VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(turn_id,actor_hash) DO UPDATE SET revision=excluded.revision,
                payload_json=excluded.payload_json,updated_at_ms=excluded.updated_at_ms`)
                .run(detailId, turnId, actor, revision, encoded, current?.created_at_ms ?? now, occurred);
            const extras = Object.fromEntries(EXTRA_FIELDS.map(key => [key, compatible[key]]));
            this.db.prepare(`INSERT INTO feedback_detail_extensions VALUES(?,?,?) ON CONFLICT(detail_id)
                DO UPDATE SET payload_json=excluded.payload_json,updated_at_ms=excluded.updated_at_ms`)
                .run(detailId, JSON.stringify(extras), occurred);
            // Separate metadata avoids adding unknown keys/columns to payloads
            // read or written by immutable v25/v26 implementations.
            const previousPrimary = this.db.prepare('SELECT reason FROM feedback_native_primary_reason WHERE detail_id=?').get(detailId);
            if (Object.hasOwn(options, 'nativePrimaryReason') || previousPrimary) {
                let primary = Object.hasOwn(options, 'nativePrimaryReason') ? options.nativePrimaryReason : previousPrimary.reason;
                if (!payload.reasons.includes(primary)) primary = null;
                this.db.prepare('INSERT INTO feedback_native_primary_reason VALUES(?,?) ON CONFLICT(detail_id) DO UPDATE SET reason=excluded.reason').run(detailId, primary);
            }
            const target = Object.fromEntries(['account_id', 'chat_id', 'thread_id', 'agent_id',
                'primary_answer_message_id', 'chat_type', 'session_id', 'run_id', 'prompt_sha256', 'answer_sha256', 'patch_id']
                .map(key => [key, turn[key] ?? null]));
            if (origin === 'h5') this.db.prepare('INSERT INTO feedback_detail_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
                .run(eventId, detailId, turnId, actor, revision, encoded, JSON.stringify(target), ratingEventId,
                    input.idempotency_key, requestHash, occurred, 'h5');
            const effectiveSignal = this.store._currentFeedback(turnId, actor, 'card')?.signal ?? null;
            this.db.prepare('INSERT INTO feedback_detail_v2_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
                .run(eventId, detailId, turnId, actor, revision, JSON.stringify({ ...compatible, signal: effectiveSignal }),
                    JSON.stringify(target), ratingEventId, input.idempotency_key, requestHash, occurred, origin);
            this.catalog.record(detailId,revision,eventId,projected.selections);
            this.taxonomy.record(detailId,revision,eventId,business.selections);
            return { detail_id: detailId, revision, event_id: eventId, duplicate: false };
        });
    }
    recordCardSelection(params, selection) {
        return this.store._transaction(() => {
            this.store._requireTurnContext(params, true);
            if (selection.customReason) {
                const normalized=selection.customReason.normalize('NFKC').trim().toLocaleLowerCase();
                const existing=this.catalog.entries().find(r=>r.active&&r.label.normalize('NFKC').toLocaleLowerCase()===normalized);
                if(existing) selection={signal:selection.signal,reason:existing.code};
            }
            const actor = this.store.hashActor(params.accountId, params.actorOpenId);
            const replay = this.db.prepare('SELECT revision,event_id FROM feedback_detail_v2_revisions WHERE turn_id=? AND actor_hash=? AND idempotency_key=?')
                .get(params.turnId, actor, params.idempotencyKey);
            if (replay) return { accepted: true, turnId: params.turnId, revision: replay.revision, event_id: replay.event_id, duplicate: true };
            const before = this.read(params.turnId, params.actorOpenId);
            const payload = { ...before.payload, signal: selection.signal };
            const rating = this.store._currentFeedback(params.turnId,
                this.store.hashActor(params.accountId, params.actorOpenId), 'card');
            if (selection.customReason) payload.custom_reasons = strings([...new Set([...payload.custom_reasons, selection.customReason])], 8, 60);
            else if (selection.reason) {
                const stored = this.db.prepare('SELECT np.reason FROM feedback_native_primary_reason np JOIN feedback_details fd ON fd.detail_id=np.detail_id WHERE fd.turn_id=? AND fd.actor_hash=?').get(params.turnId, actor);
                // A pre-v27 single cause is unambiguous. Preserve older mixed
                // selections rather than guessing which cause was the primary.
                const primary = stored ? stored.reason && !payload.reasons.includes(stored.reason) && payload.reasons.includes(rating?.reason_code) ? rating.reason_code : stored.reason :
                    payload.reasons.length === 1 && rating?.signal === 'needs_improvement' ? payload.reasons[0] : null;
                payload.reasons = [...new Set([...payload.reasons.filter(code => code !== primary), selection.reason])].sort();
            }
            const result = this.save(params.turnId, params.actorOpenId, {
                revision: before.revision, rating_event_id: before.rating_event_id,
                idempotency_key: params.idempotencyKey, payload,
            }, { origin: 'card', actorIdType: params.actorIdType, allowRetired:true,
                ...(selection.reason ? { nativePrimaryReason: selection.reason } : {}),
                legacyReason: selection.signal === 'needs_improvement' ?
                    (LEGACY_REASONS.has(selection.reason) ? selection.reason : selection.reason || selection.customReason ? 'other' : undefined) : undefined });
            new (__m5.SharedFeedbackStore)(this).recordQuick(params,selection,result,{signal:rating?.signal??null,reason:rating?.reason_code??null,custom_reason:null});
            return { ...result, accepted: true, turnId: params.turnId };
        });
    }
    decorateSummary(turnId, summary) {
        const counts = new Map((summary.needsImprovement?.reasons ?? []).map(item => [item.reason, item.count]));
        const custom = new Map();
        const rows = this.db.prepare(`SELECT fc.reason_code,fe.occurred_at_ms,fd.updated_at_ms,fd.detail_id,fd.payload_json,fx.payload_json extras FROM feedback_current fc
            JOIN feedback_events fe ON fe.event_id=fc.latest_event_id
            JOIN feedback_details fd ON fd.turn_id=fc.turn_id AND fd.actor_hash=fc.actor_hash
            LEFT JOIN feedback_detail_extensions fx ON fx.detail_id=fd.detail_id
            WHERE fc.turn_id=? AND fc.source='card' AND fc.signal='needs_improvement'`).all(turnId);
        for (const row of rows) {
            const original = JSON.parse(row.payload_json), extra = row.extras ? JSON.parse(row.extras) : {};
            const payload = this.catalog.decode(normalizeDetails({...original,...extra},{historical:true}),this.catalog.state(row.detail_id)).payload;
            if (row.reason_code && row.occurred_at_ms > row.updated_at_ms) {
                const native = this.db.prepare('SELECT reason FROM feedback_native_primary_reason WHERE detail_id=?').get(row.detail_id);
                const primary = payload.reasons.includes(native?.reason) ? native.reason : payload.reasons.find(code => LEGACY_REASONS.has(code));
                payload.reasons = [...new Set([...payload.reasons.filter(code => code !== primary), row.reason_code])];
            }
            if (row.reason_code) counts.set(row.reason_code, Math.max(0, (counts.get(row.reason_code) ?? 0) - 1));
            for (const reason of payload.reasons ?? []) if (this.catalog.known(payload.reasons).has(reason)) counts.set(reason, (counts.get(reason) ?? 0) + 1);
            for (const reason of payload.custom_reasons ?? []) custom.set(reason, (custom.get(reason) ?? 0) + 1);
        }
        return { ...summary, reasonCatalog:this.catalog.entries(), reasonLabels:this.catalog.labels(), needsImprovement: { ...summary.needsImprovement,
            reasons: [...counts].filter(([, count]) => count > 0).map(([reason, count]) => ({ reason, count })),
            customReasons: [...custom].map(([text, count]) => ({ text, count })) } };
    }
}


export {
  PortalStore,
  PortalError,
  REASONS,
  BUSINESS_TAGS,
  normalizeDetails,
};
