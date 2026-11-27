// @ts-nocheck
import * as __m4 from '../core/lark-client.js';
import * as __m5 from './portal-entry-names.js';

import * as https from 'node:https';
import { randomBytes, createHash } from 'node:crypto';
import { PortalError } from './portal-store.js';

const secret = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
function cookie(req, name) {
    const match = (req.headers.cookie ?? '').split(';').map(item => item.trim())
        .find(item => item.startsWith(name + '='));
    return match?.slice(name.length + 1) ?? '';
}
function requestJson(url, { method = 'GET', headers = {}, body, stage } = {}) {
    return new Promise((resolve, reject) => {
        function failure(response, payload, transportCode) {
            const error = new PortalError('identity_provider_unavailable', 502);
            const requestId = response?.headers?.['x-tt-logid'];
            error.diagnostics = {
                stage: ['token_exchange', 'user_profile'].includes(stage) ? stage : 'identity_request',
                ...(Number.isInteger(response?.statusCode) ? { http_status: response.statusCode } : {}),
                ...(Number.isSafeInteger(payload?.code) ? { provider_code: payload.code } : {}),
                ...(typeof payload?.error === 'string' && /^[a-z_]{1,64}$/.test(payload.error) ? { provider_error: payload.error } : {}),
                ...(typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(requestId) ? { provider_request_id: requestId } : {}),
                ...(typeof transportCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(transportCode) ? { transport_code: transportCode } : {}),
            };
            return error;
        }
        const encoded = body === undefined ? undefined : JSON.stringify(body);
        const request = https.request(url, { method, headers: { Accept: 'application/json',
            ...(encoded ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) } : {}), ...headers } }, response => {
            const chunks = []; let size = 0;
            response.on('data', chunk => {
                size += chunk.length;
                if (size > 262144) response.destroy(new Error('response_limit'));
                else chunks.push(chunk);
            });
            response.on('error', error => reject(failure(response, undefined, error.code)));
            response.on('end', () => {
                try {
                    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    if (response.statusCode !== 200 || (payload.code !== undefined && payload.code !== 0)) {
                        reject(failure(response, payload)); return;
                    }
                    resolve(payload);
                } catch { reject(failure(response)); }
            });
        });
        request.setTimeout(8000, () => request.destroy(Object.assign(new Error('identity_timeout'), { code: 'ETIMEDOUT' })));
        request.on('error', error => reject(failure(undefined, undefined, error.code)));
        request.end(encoded);
    });
}

function createPlatformIdentity(cfg, transport = requestJson) {
    function clientFor(accountId) {
        const { LarkClient } = __m4;
        const client = LarkClient.fromCfg(cfg, accountId);
        if (!client.account.enabled || !['feishu', 'lark'].includes(client.account.brand))
            throw new PortalError('account_unavailable', 503);
        return client;
    }
    const lookupEntryNames = __m5.createEntryNameLookup(accountId => clientFor(accountId).sdk);
    return {
        application(accountId) {
            const client = clientFor(accountId);
            const credentials = client.requireCredentials();
            return { appId: credentials.appId, brand: client.account.brand };
        },
        async exchange(accountId, code, redirectUri, verifier) {
            const client = clientFor(accountId);
            const credentials = client.requireCredentials();
            const brand = client.account.brand === 'lark' ? 'larksuite.com' : 'feishu.cn';
            // The authorize API's PKCE guidance pairs this flow with v2.
            // BOE1 Test returned 20049 for the same PKCE flow on v3. Retain
            // challenge/verifier and client authentication on the v2 endpoint.
            const token = await transport(`https://open.${brand}/open-apis/authen/v2/oauth/token`, { method: 'POST', stage: 'token_exchange',
                body: { grant_type: 'authorization_code', client_id: credentials.appId,
                    client_secret: credentials.appSecret, code, redirect_uri: redirectUri, code_verifier: verifier } });
            if (typeof token.access_token !== 'string' || !token.access_token) throw new PortalError('identity_invalid', 401);
            const profile = await transport(`https://open.${brand}/open-apis/authen/v1/user_info`,
                { stage: 'user_profile', headers: { Authorization: 'Bearer ' + token.access_token } });
            if (typeof profile.data?.open_id !== 'string' || !profile.data.open_id)
                throw new PortalError('identity_invalid', 401);
            // Access/refresh tokens never enter cookies, feedback SQLite or logs.
            return { actorOpenId: profile.data.open_id, displayName: profile.data.name || '',
                tenantKey: profile.data.tenant_key || '', accountId };
        },
        async entryNames(turn, store, grants = []) {
            const names = await lookupEntryNames(turn, store, grants);
            if (turn.chat_type !== 'group' || grants.every(v => names[v.actorOpenId])) return names;
            // Existing group names remain a best-effort fallback. Only expose
            // names belonging to the verified pending callback actors.
            const wanted = new Set(grants.map(v => v.actorOpenId));
            const sdk = clientFor(turn.account_id).sdk, seen = new Set(); let pageToken;
            const deadline = Date.now() + 3000;
            for (let page = 0; page < 30; page++) {
                if (Date.now() >= deadline) break;
                try {
                    const response = await sdk.request({method:'GET',timeout:Math.max(100,deadline-Date.now()),url:`/open-apis/im/v1/chats/${encodeURIComponent(turn.chat_id)}/members`,params:{member_id_type:'open_id',page_size:100,...(pageToken?{page_token:pageToken}:{})}});
                    if(response?.code!==0||!Array.isArray(response.data?.items))break;
                    for(const item of response.data.items)if(wanted.has(item.member_id)&&typeof item.name==='string'&&item.name.trim())names[item.member_id]=item.name;
                    if(!response.data.has_more)break;pageToken=response.data.page_token;if(!pageToken||seen.has(pageToken))break;seen.add(pageToken);
                } catch { break; }
            }
            return names;
        },
        async authorize(viewer, turn, store) {
            if (viewer.accountId !== turn.account_id) return false;
            if (turn.chat_type === 'p2p')
                return store.hashActor(turn.account_id, viewer.actorOpenId) === turn.requester_actor_hash;
            const sdk = clientFor(turn.account_id).sdk;
            let pageToken;
            const seen = new Set();
            const deadline = Date.now() + 8000;
            // Bounded membership check. Failure/unsupported historical DMs do
            // not grant access; no directory-wide fallback is performed.
            for (let page = 0; page < 30; page++) {
                if (Date.now() >= deadline) throw new PortalError('access_check_unavailable', 503);
                const response = await sdk.request({ method: 'GET',
                    timeout: Math.max(100, deadline - Date.now()),
                    url: `/open-apis/im/v1/chats/${encodeURIComponent(turn.chat_id)}/members`,
                    params: { member_id_type: 'open_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } });
                if (response?.code !== 0 || !Array.isArray(response.data?.items)) return false;
                if (response.data.items.some(member => member.member_id === viewer.actorOpenId)) return true;
                if (!response.data.has_more) return false;
                pageToken = response.data.page_token;
                if (!pageToken || seen.has(pageToken)) return false;
                seen.add(pageToken);
            }
            throw new PortalError('access_check_unavailable', 503);
        },
    };
}

class PortalAuth {
    constructor(publicUrl, identity, now = Date.now) {
        this.publicUrl = publicUrl; this.path = new URL(publicUrl).pathname;
        const instance = digest(publicUrl).slice(0, 12);
        this.loginCookie = 'bs_feedback_login_' + instance;
        this.sessionCookie = 'bs_feedback_session_' + instance;
        this.identity = identity; this.now = now; this.pending = new Map(); this.sessions = new Map();
    }
    prune() {
        for (const map of [this.pending, this.sessions])
            for (const [key, item] of map) if (item.expires <= this.now()) map.delete(key);
    }
    begin(turn, req, res) {
        this.prune();
        if (this.pending.size >= 512) throw new PortalError('login_busy', 429);
        const state = secret(), nonce = secret(), verifier = secret() + secret();
        const application = this.identity.application(turn.account_id);
        this.pending.set(digest(state), { nonce: digest(nonce), verifier, turnId: turn.turn_id,
            accountId: turn.account_id, expires: this.now() + 300000 });
        const brand = application.brand === 'lark' ? 'larksuite.com' : 'feishu.cn';
        const url = new URL(`https://accounts.${brand}/open-apis/authen/v1/authorize`);
        url.search = new URLSearchParams({ client_id: application.appId, response_type: 'code',
            redirect_uri: this.publicUrl + '/oauth/callback', state,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
        res.setHeader('Set-Cookie', `${this.loginCookie}=${nonce}; Path=${this.path}; Secure; HttpOnly; SameSite=Lax; Max-Age=300`);
        res.writeHead(302, { Location: url.href }); res.end();
    }
    async complete(url, req, res) {
        this.prune();
        const state = url.searchParams.get('state') ?? '';
        const pending = this.pending.get(digest(state));
        if (!pending || pending.nonce !== digest(cookie(req, this.loginCookie)))
            throw new PortalError('login_expired', 401);
        this.pending.delete(digest(state));
        const code = url.searchParams.get('code');
        if (!code || code.length > 2048 || url.searchParams.has('error')) throw new PortalError('login_denied', 401);
        let viewer;
        try {
            viewer = await this.identity.exchange(pending.accountId, code,
                this.publicUrl + '/oauth/callback', pending.verifier);
        } catch (error) {
            if (error instanceof PortalError) error.turnId = pending.turnId;
            throw error;
        }
        if (!viewer?.actorOpenId || viewer.accountId !== pending.accountId) throw new PortalError('identity_invalid', 401);
        this.prune();
        if (this.sessions.size >= 4096) throw new PortalError('login_busy', 429);
        const token = secret();
        this.sessions.set(digest(token), { ...viewer, csrf: secret(), expires: this.now() + 3600000 });
        res.setHeader('Set-Cookie', [
            `${this.sessionCookie}=${token}; Path=${this.path}; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`,
            `${this.loginCookie}=; Path=${this.path}; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
        ]);
        res.writeHead(303, { Location: this.publicUrl + '/?turn_id=' + encodeURIComponent(pending.turnId) }); res.end();
    }
    viewer(req) {
        this.prune();
        return this.sessions.get(digest(cookie(req, this.sessionCookie))) ?? null;
    }
    logout(req, res) {
        this.sessions.delete(digest(cookie(req, this.sessionCookie)));
        res.setHeader('Set-Cookie', `${this.sessionCookie}=; Path=${this.path}; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
    }
    close() { this.sessions.clear(); this.pending.clear(); }
}


export {
  PortalAuth,
  createPlatformIdentity,
  requestJson,
};
