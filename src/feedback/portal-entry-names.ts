// @ts-nocheck
import * as __m1 from '../core/user-basic-info.js';
// Display names are optional metadata. Only trusted callback IDs are queried;
// name lookup never grants access and never changes the callback identity.
function cleanName(value) {
    return __m1.displayName(value);
}
function createEntryNameLookup(sdkFor, now = Date.now) {
    const cache = new Map(), pending = new Map();
    return async function entryNames(turn, _store, grants = []) {
        const ids = [...new Set(grants.map(v => v.actorOpenId).filter(v => typeof v === 'string' && v.startsWith('ou_')))].slice(0, 16);
        if (!ids.length) return {};
        const key = turn.account_id + '\0' + [...ids].sort().join('\0');
        if (pending.has(key)) return pending.get(key);
        const work = (async () => {
            const names = {}, missing = [];
            for (const id of ids) {
                const item = cache.get(turn.account_id + '\0' + id);
                if (item && item.expires > now()) { if (item.name) names[id] = item.name; }
                else missing.push(id);
            }
            const deadline = now() + 3000;
            for (let i = 0; i < missing.length; i += 10) {
                const batch = missing.slice(i, i + 10), resolved = {};
                try {
                    if (now() >= deadline) break;
                    const response = await sdkFor(turn.account_id).request({method: 'POST', timeout: Math.max(100, deadline - now()),
                        url: '/open-apis/contact/v3/users/basic_batch', params: {user_id_type: 'open_id'}, data: {user_ids: batch}});
                    if (response?.code === 0 && Array.isArray(response.data?.users))
                        for (const user of response.data.users) if (batch.includes(user.user_id)) {
                            const name = cleanName(user.name) || cleanName(user.i18n_name?.zh_cn) || cleanName(user.i18n_name?.en_us);
                            if (name) resolved[user.user_id] = name;
                        }
                } catch { /* Missing scope, refusal or outage cannot block feedback. */ }
                for (const id of batch) {
                    const name = resolved[id] || '';
                    cache.set(turn.account_id + '\0' + id, {name, expires: now() + (name ? 300000 : 30000)});
                    if (name) names[id] = name;
                }
                while (cache.size > 1024) cache.delete(cache.keys().next().value);
            }
            return names;
        })();
        pending.set(key, work);
        try { return await work; } finally { pending.delete(key); }
    };
}

export {
  cleanName,
  createEntryNameLookup,
};
