// @ts-nocheck
import * as fs from 'node:fs';
import * as path from 'node:path';

// Exact-link metadata only, published beside the private feedback database.
// The portal never executes a knowledge CLI or fetches a pasted remote URL.
class CaseLinks {
    constructor(databasePath) {
        this.file = path.join(path.dirname(databasePath), 'feedback-case-links.json');
        this.stamp = null; this.catalog = null;
    }
    examples() {
        // Load through the same bounded, private catalog and validation path.
        // Examples do not associate themselves with feedback or grant access
        // to the external Oncall system.
        const status = this.resolve('0');
        if (!status.available) return [];
        const formats = new Map();
        for (const caseId of Object.keys(this.catalog.cases).reverse()) {
            for (const link of this.resolve(caseId).links) {
                const url = new URL(link);
                const kind = url.pathname === '/admin/review/all' ? 'detail' : 'conversation';
                if (!formats.has(kind)) formats.set(kind, { case_id: caseId, url: link,
                    label: kind === 'detail' ? '工单详情' : '工单会话', kind });
            }
            if (formats.size === 2) break;
        }
        return [...formats.values()];
    }
    resolve(caseId) {
        if (typeof caseId !== 'string' || !/^[\p{L}\p{N}_:#./-]{1,128}$/u.test(caseId))
            return { available: Boolean(this.catalog), links: [] };
        try {
            const stat = fs.statSync(this.file);
            if (stat.size > 1048576) throw new Error('catalog_too_large');
            const stamp = stat.mtimeMs + ':' + stat.size;
            if (stamp !== this.stamp) {
                const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                if (data.schema_version !== 1 || !data.cases || typeof data.cases !== 'object' || Array.isArray(data.cases))
                    throw new Error('catalog_invalid');
                this.catalog = data; this.stamp = stamp;
            }
            const links = Object.hasOwn(this.catalog.cases, caseId) ? this.catalog.cases[caseId] : [];
            const safe = Array.isArray(links) ? links.filter(value => {
                if (typeof value !== 'string' || value.length > 2048) return false;
                try {
                    const u = new URL(value);
                    return u.protocol === 'https:' && !u.username && !u.password && u.hostname === 'oncall.bytedance.net' &&
                        (u.pathname === '/admin/review/all' && u.searchParams.get('id') === caseId ||
                         u.pathname === '/chats/user/userCase' && u.searchParams.get('cross_oncall_flow_id') === caseId);
                } catch { return false; }
            }).slice(0, 4) : [];
            return { available: true, links: [...new Set(safe)], source: {
                title: String(this.catalog.source?.title ?? '').slice(0, 100),
                revision: String(this.catalog.source?.revision ?? '').slice(0, 40),
                fetched_at: String(this.catalog.source?.fetched_at ?? '').slice(0, 80) } };
        } catch {
            this.catalog = null; this.stamp = null;
            return { available: false, links: [] };
        }
    }
}


export {
  CaseLinks,
};
