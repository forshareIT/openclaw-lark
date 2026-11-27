// @ts-nocheck
import { BUSINESS_TAGS } from './portal-model.js';
const LEGACY_BUSINESS = new Set(['account','bill','product','metering','budget','cost']);
// New domains stay outside the strict v26-v28 business_tags payload. Older
// writers can edit their known fields without dropping these separate facts.
class BusinessTaxonomy {
    constructor(db) {
        this.db=db;
        db.exec(`CREATE TABLE IF NOT EXISTS feedback_detail_taxonomy_state (
            detail_id TEXT PRIMARY KEY REFERENCES feedback_details(detail_id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,selections_json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_taxonomy_revisions (
            event_id TEXT PRIMARY KEY REFERENCES feedback_detail_v2_revisions(event_id) ON DELETE CASCADE,
            selections_json TEXT NOT NULL);`);
        db.prepare("INSERT OR IGNORE INTO feedback_extension_schema VALUES('business_taxonomy',1)").run();
    }
    state(detailId) {
        const row=detailId&&this.db.prepare('SELECT selections_json FROM feedback_detail_taxonomy_state WHERE detail_id=?').get(detailId);
        return row?JSON.parse(row.selections_json):[];
    }
    snapshot(eventId,detailId,revision) {
        let row=this.db.prepare('SELECT selections_json FROM feedback_taxonomy_revisions WHERE event_id=?').get(eventId);
        if(!row&&detailId&&revision)row=this.db.prepare(`SELECT tax.selections_json FROM feedback_taxonomy_revisions tax
            JOIN feedback_detail_v2_revisions ev ON ev.event_id=tax.event_id
            WHERE ev.detail_id=? AND ev.revision<? ORDER BY ev.revision DESC LIMIT 1`).get(detailId,revision);
        return row?JSON.parse(row.selections_json):null;
    }
    decode(payload,selections=[]) {
        const codes=[...new Set([...payload.business_tags,...selections.filter(item=>!LEGACY_BUSINESS.has(item.code)).map(item=>item.code)])].sort();
        const labels=Object.fromEntries(Object.entries(BUSINESS_TAGS).map(([code,value])=>[code,value.label]));
        for(const item of selections)if(codes.includes(item.code))labels[item.code]=item.label;
        return {payload:{...payload,business_tags:codes},labels};
    }
    encode(payload) {
        return {payload:{...payload,business_tags:payload.business_tags.filter(code=>LEGACY_BUSINESS.has(code))},
            selections:payload.business_tags.map(code=>({code,label:BUSINESS_TAGS[code]?.label??code}))};
    }
    record(detailId,revision,eventId,selections) {
        const json=JSON.stringify(selections);
        this.db.prepare('INSERT INTO feedback_detail_taxonomy_state VALUES(?,?,?) ON CONFLICT(detail_id) DO UPDATE SET revision=excluded.revision,selections_json=excluded.selections_json').run(detailId,revision,json);
        this.db.prepare('INSERT INTO feedback_taxonomy_revisions VALUES(?,?)').run(eventId,json);
    }
}

export {
  BusinessTaxonomy,
  LEGACY_BUSINESS,
};
