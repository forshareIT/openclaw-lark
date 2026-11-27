// @ts-nocheck
import * as __m1 from './portal-entry-inbox.js';

const PORTAL_PATH = '/plugins/openclaw-lark/feedback-portal';
const TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const builders = new Map();
function registerPortalLinkBuilder(publicUrl,builder){builders.set(publicUrl,builder);return ()=>{if(builders.get(publicUrl)===builder)builders.delete(publicUrl);};}

function normalizePortalSettings(raw) {
    if (raw?.enabled !== true) return Object.freeze({ enabled: false });
    try {
        const url = new URL(raw.publicUrl);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
            url.pathname.replace(/\/+$/, '') !== PORTAL_PATH) return Object.freeze({ enabled: false });
        return Object.freeze({ enabled: true, publicUrl: url.origin + PORTAL_PATH,
            brand: raw.brand === 'lark' ? 'lark' : 'feishu' });
    } catch { return Object.freeze({ enabled: false }); }
}

function portalLinks(turnId, settings) {
    if (!settings?.enabled || !TURN_ID.test(turnId)) return null;
    const url = new URL(settings.publicUrl + '/');
    url.searchParams.set('turn_id', turnId);
    const entry=builders.get(settings.publicUrl)?.(turnId)??__m1.signForDatabase(settings.entryStoragePath,settings.publicUrl,turnId);
    if(entry)url.hash=new URLSearchParams({entry}).toString();
    const host = settings.brand === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn';
    return { ...(entry?{entry}:{}),default_url: url.href, ios_url: url.href, android_url: url.href,
        pc_url: `https://${host}/client/web_url/open?mode=sidebar-semi&url=${encodeURIComponent(url.href)}` };
}


export {
  PORTAL_PATH,
  TURN_ID,
  normalizePortalSettings,
  portalLinks,
  registerPortalLinkBuilder,
};
