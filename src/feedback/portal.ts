// @ts-nocheck
import * as __m7 from './store.js';
import * as __m8 from './portal-collaboration.js';
import * as __m9 from './portal-entry.js';
import * as __m10 from './portal-cases.js';
import * as __m11 from './portal-store.js';
import * as __m12 from './portal-entry-names.js';
import * as __m13 from './portal-entry-names.js';
import * as __m14 from './card-refresh.js';
import * as __m15 from './card-refresh.js';
import * as __m16 from './store.js';
import { resolveFeedbackAssetRoot } from './portal-assets';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { PortalStore, PortalError, REASONS, BUSINESS_TAGS } from './portal-store.js';
import { PortalAuth, createPlatformIdentity } from './portal-auth.js';
import { PORTAL_PATH, TURN_ID } from './portal-settings.js';

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const ASSETS = {
    '/': ['portal.html', 'text/html; charset=utf-8'],
    '/assets/portal-drafts.js': ['portal-drafts.js', 'text/javascript; charset=utf-8'],
    '/assets/portal-case-format.js': ['portal-case-format.js', 'text/javascript; charset=utf-8'],
    '/assets/portal-entry-client.js': ['portal-entry-client.js', 'text/javascript; charset=utf-8'],
    '/assets/portal-client.js': ['portal-client.js', 'text/javascript; charset=utf-8'],
    '/assets/portal.css': ['portal.css', 'text/css; charset=utf-8'],
};
function headers(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
}
function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}
async function body(req) {
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json'))
        throw new PortalError('json_required', 415);
    let bytes = 0; const chunks = [];
    for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 131072) throw new PortalError('body_too_large', 413);
        chunks.push(Buffer.from(chunk));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new PortalError('invalid_json'); }
}

function createFeedbackPortalHandler({ store, resolveStore, publicUrl, cfg, identity = createPlatformIdentity(cfg),
    auth = new PortalAuth(publicUrl, identity), refresh, logger, assetRoot = resolveFeedbackAssetRoot() }) {
    const settingsFor = accountId => __m7.resolveFeedbackConfig(cfg, accountId);
    const { SharedFeedbackStore } = __m8;
    const createStoreViews = targetStore => {
        const nextDetails = new PortalStore(targetStore, { reasonCatalog: settingsFor(undefined).reasonCatalog, identityDisplayForAccount: accountId => settingsFor(accountId).identity.display });
        return { details: nextDetails, shared: new SharedFeedbackStore(nextDetails) };
    };
    let activeStore = store;
    let { details, shared } = createStoreViews(activeStore);
    let closed = false;
    const ensureStore = () => {
        if (activeStore && !activeStore.closed) return activeStore;
        const next = resolveStore?.();
        if (!next || next.closed) return activeStore;
        activeStore = next;
        ({ details, shared } = createStoreViews(activeStore));
        closed = false;
        return activeStore;
    };
    const entry = new (__m9.PortalEntry)({ store: activeStore, resolveStore: ensureStore, publicUrl, identity, settingsFor });
    const caseLinks = new (__m10.CaseLinks)(activeStore.databasePath);
    const origin = new URL(publicUrl).origin;
    const safeAssets = Object.fromEntries(Object.entries(ASSETS)
        .map(([route, [file, type]]) => [route, { type, data: fs.readFileSync(path.join(assetRoot, file)) }]));
    const mutations = new Map();
    async function handler(req, res) {
        let url;
        try { url = new URL(req.url, origin); }
        catch { headers(res); json(res, 400, { error: 'invalid_target' }); return true; }
        if (url.pathname !== PORTAL_PATH && !url.pathname.startsWith(PORTAL_PATH + '/')) return false;
        headers(res);
        try {
            const route = url.pathname.slice(PORTAL_PATH.length);
            if (req.method === 'GET' && route === '') {
                res.writeHead(302, { Location: publicUrl + '/' + url.search }); res.end(); return true;
            }
            if (req.method === 'GET' && safeAssets[route]) {
                res.writeHead(200, { 'Content-Type': safeAssets[route].type }); res.end(safeAssets[route].data); return true;
            }
            const currentStore = ensureStore();
            if (req.method === 'GET' && route === '/oauth/start') {
                const turnId = url.searchParams.get('turn_id') ?? '';
                if (!TURN_ID.test(turnId)) throw new PortalError('invalid_target');
                const turn = details.target(turnId);
                auth.begin(turn, req, res); return true;
            }
            if (req.method === 'GET' && route === '/oauth/callback') {
                await auth.complete(url, req, res); return true;
            }
            const entryMatch=route.match(/^\/api\/entry\/([^/]+)$/);
            if(entryMatch&&TURN_ID.test(entryMatch[1])){
                const target=details.target(entryMatch[1]);
                if(!settingsFor(target.account_id).enabled)throw new PortalError('feedback_disabled',403);
                if(req.method==='GET')json(res,200,await entry.list(req,res,target));
                else if(req.method==='POST')json(res,200,await entry.claim(req,res,target,await body(req)));
                else throw new PortalError('method_not_allowed',405);
                return true;
            }
            const match = route.match(/^\/api\/turns\/([^/]+)(\/history|\/cases|\/shared|\/shared\/history|\/rating)?$/);
            if (!match || !TURN_ID.test(match[1])) throw new PortalError('not_found', 404);
            const turnId = match[1];
            const turn = details.target(turnId);
            let viewer = req.headers['x-feedback-entry']?entry.viewer(req,turn.account_id,turnId):auth.viewer(req)||entry.viewer(req,turn.account_id,turnId);
            if (!viewer) return json(res, 401,req.headers['x-feedback-entry']?{error:'entry_required'}:{ error: 'login_required', login_url: publicUrl + '/oauth/start?turn_id=' + turnId }), true;
            if(req.headers['x-feedback-entry'])entry.requireLink(req,turn);
            const settings = settingsFor(turn.account_id);
            if (!settings.enabled) throw new PortalError('feedback_disabled', 403);
            if (viewer.accountId !== turn.account_id)
                return json(res, 401, { error: 'account_login_required', login_url: publicUrl + '/oauth/start?turn_id=' + turnId }), true;
            let permitted = false;
            try { permitted = await entry.authorize(viewer, turn); }
            catch { throw new PortalError('access_check_unavailable', 503); }
            if (!permitted) throw new PortalError(turn.chat_type ? 'access_denied' : 'historical_access_unverified', 403);
            if(viewer.sharedOnly&&match[2]&&!['/shared','/shared/history','/cases'].includes(match[2]))throw new PortalError('shared_only',403);
            viewer = await entry.refreshName(viewer, turn);
            if (req.method === 'GET') {
                if (match[2] === '/shared') return json(res,200,{detail:shared.read(turnId),personal_signal:viewer.sharedOnly?null:details.read(turnId,viewer.actorOpenId).current_signal,quick_reasons:details.decorateSummary(turnId,currentStore.queryTurnFeedbackAggregate({turnId})).needsImprovement.reasons}),true;
                if (match[2] === '/shared/history') return json(res,200,{items:entry.annotate(shared.history(turnId,viewer.actorOpenId))}),true;
                if (match[2] === '/history') return json(res, 200, { items: details.history(turnId, viewer.actorOpenId) }), true;
                if (match[2] === '/cases') {
                    const caseId = url.searchParams.get('case_id') ?? '';
                    if (!/^[\p{L}\p{N}_:#./-]{1,128}$/u.test(caseId)) throw new PortalError('invalid_case_link');
                    return json(res, 200, { case_id: caseId, ...caseLinks.resolve(caseId) }), true;
                }
                return json(res, 200, { target: { turn_id: turnId, question: turn.prompt_preview ?? '',
                    answer: turn.answer_preview ?? '', content_truncated: Boolean(turn.content_truncated),
                    answer_message_id: turn.primary_answer_message_id, agent_id: turn.agent_id,
                    started_at_ms: turn.started_at_ms, thread_id:turn.thread_id, chat_type:turn.chat_type, feedback_scope:'answer' },
                    viewer: { name: viewer.displayName || '当前用户',
                        shared_draft_scope:createHash('sha256').update('shared-v1\0'+turn.account_id+'\0'+turnId+'\0'+currentStore.hashActor(turn.account_id,viewer.actorOpenId)).digest('hex'),
                        draft_scope: createHash('sha256').update(turn.account_id+'\0'+turnId+'\0'+currentStore.hashActor(turn.account_id,viewer.actorOpenId)).digest('hex') },
                    capabilities:{shared_only:Boolean(viewer.sharedOnly),identity_source:viewer.identitySource??'feishu_oauth'},
                    detail: viewer.sharedOnly?{revision:0,payload:__m11.normalizeDetails({}),current_signal:null,rating_event_id:null}:details.read(turnId, viewer.actorOpenId), reasons: details.catalog.labels(), reason_options: details.catalog.entries(), business_tags: BUSINESS_TAGS,
                    shared:shared.read(turnId),
                    quick_reasons:details.decorateSummary(turnId,currentStore.queryTurnFeedbackAggregate({turnId})).needsImprovement.reasons,
                    custom_reason_options: details.decorateSummary(turnId, currentStore.queryTurnFeedbackAggregate({ turnId })).needsImprovement.customReasons.map(item => item.text), csrf: viewer.csrf }), true;
            }
            if (req.method !== 'POST' || match[2] && !['/shared','/rating'].includes(match[2])) throw new PortalError('method_not_allowed', 405);
            if (req.headers.origin !== origin || req.headers['x-feedback-csrf'] !== viewer.csrf)
                throw new PortalError('request_not_authorized', 403);
            const rateKey = currentStore.hashActor(turn.account_id, viewer.actorOpenId);
            const now = Date.now();
            for (const [key, bucket] of mutations) if (bucket.until <= now) mutations.delete(key);
            const bucket = mutations.get(rateKey) ?? { count: 0, until: now + 60000 };
            if (bucket.count >= 30 || mutations.size >= 4096 && !mutations.has(rateKey)) throw new PortalError('save_rate_limited', 429);
            bucket.count++; mutations.set(rateKey, bucket);
            const input = await body(req);
            if(viewer.sharedOnly&&match[2]!=='/shared')throw new PortalError('shared_only',403);
            if(match[2]==='/shared'){
                const saved=viewer.sharedOnly?entry.save(shared,turn,{...viewer,displayName:settings.identity.display==='none'?'':viewer.displayName},input):shared.save(turnId,viewer.actorOpenId,input,{displayName:settings.identity.display==='none'?'':viewer.displayName});
                if(settings.identity.display!=='none'&&__m12.cleanName(viewer.displayName))try{currentStore.upsertActorProfile({accountId:turn.account_id,actorOpenId:viewer.actorOpenId,displayName:viewer.displayName||'飞书成员',observedAtMs:now});}catch{}
                json(res,200,{saved,detail:saved.detail});return true;
            }
            if(match[2]==='/rating'){
                if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['signal','reason','idempotency_key'].includes(k))||!['helpful','resolved','needs_improvement'].includes(input.signal)||typeof input.idempotency_key!=='string'||!/^[A-Za-z0-9_-]{16,80}$/.test(input.idempotency_key))throw new PortalError('invalid_body');
                if(input.reason!==undefined&&(typeof input.reason!=='string'||!details.catalog.known().has(input.reason)))throw new PortalError('invalid_reason');
                const saved=details.recordCardSelection({turnId,accountId:turn.account_id,chatId:turn.chat_id,messageId:turn.primary_answer_message_id,actorOpenId:viewer.actorOpenId,actorIdType:'open_id',idempotencyKey:input.idempotency_key},{signal:input.signal,...(input.reason?{reason:input.reason}:{})});
                if(settings.identity.display!=='none'&&__m13.cleanName(viewer.displayName))try{currentStore.upsertActorProfile({accountId:turn.account_id,actorOpenId:viewer.actorOpenId,displayName:viewer.displayName||'飞书成员',observedAtMs:now});}catch{}
                try{(refresh??__m14.scheduleFeedbackCardRefresh)({cfg,accountId:turn.account_id,turnId,messageId:turn.primary_answer_message_id,chatId:turn.chat_id,actorId:viewer.actorOpenId,actorIdType:'open_id'});}catch{}
                json(res,200,{saved,detail:details.read(turnId,viewer.actorOpenId)});return true;
            }
            if (!input || typeof input !== 'object' || Array.isArray(input) ||
                Object.keys(input).some(key => !['revision', 'idempotency_key', 'rating_event_id', 'payload'].includes(key)))
                throw new PortalError('invalid_body');
            const saved = details.save(turnId, viewer.actorOpenId, input);
            if (!saved.duplicate) {
                if (settings.identity.display !== 'none') {
                    try { currentStore.upsertActorProfile({ accountId: turn.account_id, actorOpenId: viewer.actorOpenId,
                        displayName: viewer.displayName || '反馈用户', observedAtMs: now }); } catch { /* optional display cache */ }
                }
                try {
                    (refresh ?? __m15.scheduleFeedbackCardRefresh)({ cfg,
                        accountId: turn.account_id, turnId, messageId: turn.primary_answer_message_id,
                        chatId: turn.chat_id, actorId: viewer.actorOpenId, actorIdType: 'open_id' });
                } catch { /* durable save is independent from card update */ }
            }
            json(res, 200, { saved, detail: details.read(turnId, viewer.actorOpenId) });
            return true;
        } catch (error) {
            if (!res.writableEnded && !res.destroyed) {
                const status = error instanceof PortalError ? error.status : 500;
                if (req.method === 'GET' && url.pathname.startsWith(PORTAL_PATH + '/oauth/')) {
                    const reference = 'fb-login-' + randomUUID().slice(0, 8);
                    const code = error instanceof PortalError && /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'feedback_unavailable';
                    const diagnostic = { reference, code, callback_status: status };
                    // Log only bounded machine codes. No URI, code/state,
                    // Cookie, token, credential, user identity or raw error.
                    const raw = error instanceof PortalError ? error.diagnostics : null;
                    if (raw && typeof raw === 'object') {
                        for (const key of ['stage', 'provider_error', 'transport_code', 'provider_request_id'])
                            if (typeof raw[key] === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(raw[key])) diagnostic[key] = raw[key];
                        for (const key of ['http_status', 'provider_code'])
                            if (Number.isSafeInteger(raw[key])) diagnostic[key] = raw[key];
                    }
                    try { logger?.warn?.('feedback portal login failed ' + JSON.stringify(diagnostic)); } catch { /* diagnostics must not affect recovery */ }
                    const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
                    const retry = error instanceof PortalError && TURN_ID.test(error.turnId ?? '')
                        ? '<p><a class="button" href="' + escape(publicUrl + '/oauth/start?turn_id=' + encodeURIComponent(error.turnId)) + '">重新登录</a></p>' : '';
                    const hint = code === 'login_expired' ? '登录链接已失效。请关闭此页，从原回答卡片重新进入。'
                        : code === 'login_denied' ? '飞书登录未获授权，请从原回答卡片重新进入并完成授权。'
                        : '飞书身份校验未完成。可以重新登录；如果仍失败，请提供下方诊断编号。';
                    // Render the failure in embedded clients that replace
                    // navigation 4xx/5xx with a generic ERR_FAILED page.
                    // APIs still return their real rejection status; this
                    // landing page grants no session and is never cached.
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Feedback-Login-Error': code });
                    res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>飞书登录未完成</title><link rel="stylesheet" href="' + escape(publicUrl + '/assets/portal.css') + '"></head><body><main><header><div><p class="eyebrow">BILL SENTINEL</p><h1>暂时无法完成飞书登录</h1></div></header><p>' + hint + '</p><p class="muted">原来已保存的反馈不会丢失。</p>' + retry + '<details class="context"><summary>诊断信息</summary><pre>' + escape(JSON.stringify(diagnostic, null, 2)) + '</pre></details></main></body></html>');
                } else json(res, status, { error: error instanceof PortalError ? error.code : 'feedback_unavailable', ...(error instanceof PortalError && Array.isArray(error.fields)?{fields:error.fields}:{}) });
            }
            return true;
        }
    }
    handler.close = () => { if(closed)return;closed=true;auth.close();entry.close();mutations.clear(); };
    handler.entry = entry;
    return handler;
}

function registerFeedbackPortal(api) {
    const { resolveFeedbackConfig, getFeedbackStore } = __m16;
    const settings = resolveFeedbackConfig(api.config);
    if (!settings.enabled || !settings.portal?.enabled) return { enabled: false };
    try {
        const resolveStore = () => getFeedbackStore({
            cfg: api.config,
            runtime: api.runtime,
            feedbackConfig: resolveFeedbackConfig(api.config),
        });
        const store = resolveStore();
        const handler = createFeedbackPortalHandler({ cfg: api.config, store, resolveStore, publicUrl: settings.portal.publicUrl, logger: api.logger });
        // This prefix owns its own Feishu identity/session checks. Gateway
        // operator tokens are never placed in a card or handed to end users.
        api.registerHttpRoute({ path: PORTAL_PATH, match: 'prefix', auth: 'plugin', handler });
        api.on('gateway_stop', () => handler.close());
        return { enabled: true, path: PORTAL_PATH };
    } catch {
        api.logger?.warn?.('feedback portal registration failed; existing answer delivery is unaffected');
        return { enabled: false, reason: 'portal_unavailable' };
    }
}


export {
  CSP,
  createFeedbackPortalHandler,
  registerFeedbackPortal,
};
