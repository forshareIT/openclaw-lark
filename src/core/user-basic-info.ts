// @ts-nocheck
// Display metadata only. A returned name never grants access or changes an ID.
function displayName(value) {
    const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) : '';
    return /^(?:ou_|oc_|cli_)|^(?:飞书成员|当前用户|反馈用户|姓名未记录|未知用户)(?:\s*·.*)?$/.test(name) ? '' : name;
}

async function basicUserNames(sdk, userIds, timeoutMs = 1200) {
    const ids = [...new Set(userIds.filter(id => typeof id === 'string' && /^ou_[A-Za-z0-9_-]{1,128}$/.test(id)))].slice(0, 50);
    const names = new Map(), deadline = Date.now() + Math.max(1, Math.min(timeoutMs, 5000));
    for (let i = 0; i < ids.length && Date.now() < deadline; i += 10) {
        const batch = ids.slice(i, i + 10), remaining = Math.max(1, deadline - Date.now());
        let timer;
        try {
            const response = await Promise.race([
                Promise.resolve().then(() => sdk.request({method: 'POST', url: '/open-apis/contact/v3/users/basic_batch', timeout: remaining,
                    params: {user_id_type: 'open_id'}, data: {user_ids: batch}})),
                new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining); }),
            ]);
            if (response?.code !== 0 || !Array.isArray(response.data?.users)) continue;
            for (const user of response.data.users) {
                if (!user || typeof user !== 'object') continue;
                if (!batch.includes(user.user_id)) continue;
                const name = displayName(user.name) || displayName(user.i18n_name?.zh_cn) || displayName(user.i18n_name?.en_us);
                if (name) names.set(user.user_id, name);
            }
        } catch { /* Missing scope, visibility and transient failures are optional metadata. */ }
        finally { clearTimeout(timer); }
    }
    return names;
}


export {
  basicUserNames,
  displayName,
};
