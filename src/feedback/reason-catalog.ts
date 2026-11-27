// @ts-nocheck
// Versioned reason identities. Legacy payloads keep their original strict shape.
import { createHash } from 'node:crypto';
import { REASONS } from './portal-model.js';
const COMPAT_CODES = new Set(['accuracy','incomplete','no_evidence','off_topic','unclear','other',
    'reasoning','not_actionable','tool_failure','context_missing','permission','experience']);
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
function resolveReasonCatalog(overrides) {
    if (overrides !== undefined && (!Array.isArray(overrides) || overrides.length > 68)) throw new Error('invalid reason catalog');
    const values = new Map(Object.entries(REASONS).map(([code,label],position) => [code,{code,label,active:code!=='other',position}]));
    const seen = new Set();
    for (const item of overrides ?? []) {
        if (!item || !CODE.test(item.code ?? '') || typeof item.label !== 'string' || !item.label.trim() ||
            item.label.length > 60 || /[\u0000-\u001f\u007f]/.test(item.label) ||
            item.active !== undefined && typeof item.active !== 'boolean' || seen.has(item.code)) throw new Error('invalid reason catalog entry');
        seen.add(item.code);values.set(item.code,{code:item.code,label:item.label.trim(),active:item.code!=='other' && item.active!==false,
            position:values.get(item.code)?.position ?? values.size});
    }
    return [...values.values()];
}
class ReasonCatalog {
    constructor(db, definitions = resolveReasonCatalog()) {
        this.db = db;
        db.exec(`CREATE TABLE IF NOT EXISTS feedback_extension_schema (component TEXT PRIMARY KEY,version INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_reason_catalog (
            code TEXT PRIMARY KEY,label TEXT NOT NULL,active INTEGER NOT NULL,position INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_detail_reason_state (
            detail_id TEXT PRIMARY KEY REFERENCES feedback_details(detail_id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,catalog_version TEXT NOT NULL,selections_json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_reason_revisions (
            event_id TEXT PRIMARY KEY REFERENCES feedback_detail_v2_revisions(event_id) ON DELETE CASCADE,
            catalog_version TEXT NOT NULL,selections_json TEXT NOT NULL);`);
        db.prepare("INSERT OR IGNORE INTO feedback_extension_schema VALUES('reason_catalog',1)").run();
        const previous=db.prepare('SELECT code,label,active,position FROM feedback_reason_catalog ORDER BY code').all();
        const next=new Map(previous.map(row=>[row.code,{...row,active:0}]));
        for(const row of definitions)next.set(row.code,{code:row.code,label:row.label,active:Number(row.active),position:row.position});
        const desired=[...next.values()].sort((a,b)=>a.code.localeCompare(b.code));
        if(JSON.stringify(previous)!==JSON.stringify(desired)){
            const put=db.prepare('INSERT INTO feedback_reason_catalog VALUES(?,?,?,?) ON CONFLICT(code) DO UPDATE SET label=excluded.label,active=excluded.active,position=excluded.position');
            for(const row of desired)if(!previous.some(old=>JSON.stringify(old)===JSON.stringify(row)))put.run(row.code,row.label,row.active,row.position);
        }
    }
    entries() { return this.db.prepare('SELECT code,label,active,position FROM feedback_reason_catalog ORDER BY position,code').all(); }
    labels() { return Object.fromEntries(this.entries().map(r=>[r.code,r.label])); }
    version() { return createHash('sha256').update(JSON.stringify(this.entries())).digest('hex'); }
    known(extra=[]) { return new Set([...COMPAT_CODES,...this.entries().map(r=>r.code),...extra]); }
    active(code) { return this.db.prepare('SELECT active FROM feedback_reason_catalog WHERE code=?').get(code)?.active===1; }
    state(detailId) {
        const row=detailId&&this.db.prepare('SELECT * FROM feedback_detail_reason_state WHERE detail_id=?').get(detailId);
        return row ? JSON.parse(row.selections_json) : [];
    }
    snapshot(eventId, detailId, revision) {
        let row=this.db.prepare('SELECT * FROM feedback_reason_revisions WHERE event_id=?').get(eventId);
        if(!row && detailId && revision) row=this.db.prepare(`SELECT rs.* FROM feedback_reason_revisions rs
            JOIN feedback_detail_v2_revisions ev ON ev.event_id=rs.event_id
            WHERE ev.detail_id=? AND ev.revision<? ORDER BY ev.revision DESC LIMIT 1`).get(detailId,revision);
        return row ? { selections:JSON.parse(row.selections_json),catalog_version:row.catalog_version } : {selections:[],catalog_version:null};
    }
    decode(raw, selections=[]) {
        const managed=selections.filter(r=>!COMPAT_CODES.has(r.code) && raw.custom_reasons.includes(r.projection_label));
        const projected=new Set(managed.map(r=>r.projection_label));
        const reasons=[...new Set([...raw.reasons,...managed.map(r=>r.code)])].sort();
        const labels=this.labels();
        for(const value of selections) if(reasons.includes(value.code)) labels[value.code]=value.label;
        for(const code of reasons) labels[code]??=code;
        return {payload:{...raw,reasons,custom_reasons:raw.custom_reasons.filter(r=>!projected.has(r))},labels};
    }
    encode(payload) {
        const labels=this.labels();
        const selections=payload.reasons.map(code=>({code,label:labels[code]??code,
            projection_label:COMPAT_CODES.has(code)?'':(labels[code]??code).slice(0,60)}));
        const custom=[...new Set([...payload.custom_reasons,...selections.filter(r=>r.projection_label).map(r=>r.projection_label)])];
        if(custom.length>8) return null;
        return {payload:{...payload,reasons:payload.reasons.filter(code=>COMPAT_CODES.has(code)),custom_reasons:custom},selections};
    }
    record(detailId,revision,eventId,selections) {
        const version=this.version(),json=JSON.stringify(selections);
        this.db.prepare('INSERT INTO feedback_detail_reason_state VALUES(?,?,?,?) ON CONFLICT(detail_id) DO UPDATE SET revision=excluded.revision,catalog_version=excluded.catalog_version,selections_json=excluded.selections_json').run(detailId,revision,version,json);
        this.db.prepare('INSERT INTO feedback_reason_revisions VALUES(?,?,?)').run(eventId,version,json);
    }
}

export {
  ReasonCatalog,
  resolveReasonCatalog,
  COMPAT_CODES,
  CODE,
};
