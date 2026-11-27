// @ts-nocheck
import * as __m3 from './portal-entry-names.js';
import * as __m4 from './portal-case-format-lib.js';
import { randomUUID, createHash } from 'node:crypto';
import { normalizeDetails, PortalError, BUSINESS_TAGS } from './portal-store.js';
const FIELDS=Object.freeze(['reasons','custom_reasons','business_tags','custom_tags','comment','expected_answer','correction_verified','case_links']);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const empty=()=>normalizeDetails({});
function safeName(value){return typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,80):'';}
class SharedFeedbackStore{
 constructor(details){
  this.details=details;this.store=details.store;this.db=details.db;
  this.db.exec(`CREATE TABLE IF NOT EXISTS feedback_shared_state(
    turn_id TEXT PRIMARY KEY REFERENCES turns(turn_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,payload_json TEXT NOT NULL,field_versions_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,updated_by TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS feedback_shared_revisions(
    event_id TEXT PRIMARY KEY,turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,base_revision INTEGER NOT NULL,actor_hash TEXT NOT NULL,actor_name TEXT,
    before_json TEXT NOT NULL,payload_json TEXT NOT NULL,changed_fields_json TEXT NOT NULL,
    labels_json TEXT NOT NULL,target_json TEXT NOT NULL,idempotency_key TEXT NOT NULL,
    request_sha256 TEXT NOT NULL,occurred_at_ms INTEGER NOT NULL,
    UNIQUE(turn_id,revision),UNIQUE(turn_id,actor_hash,idempotency_key));
   CREATE INDEX IF NOT EXISTS feedback_shared_turn ON feedback_shared_revisions(turn_id,occurred_at_ms);
   CREATE TABLE IF NOT EXISTS feedback_public_quick_revisions(
    event_id TEXT PRIMARY KEY REFERENCES feedback_detail_v2_revisions(event_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,actor_hash TEXT NOT NULL,
    actor_name TEXT,before_json TEXT NOT NULL,payload_json TEXT NOT NULL,occurred_at_ms INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS feedback_quick_turn ON feedback_public_quick_revisions(turn_id,occurred_at_ms);`);
  this.db.prepare("INSERT OR IGNORE INTO feedback_extension_schema VALUES('collaboration',1)").run();
 }
 name(turn,actor,snapshot){
  if(this.details.identityDisplayForAccount(turn.account_id)==='none')return '匿名成员';
  const profile=this.db.prepare('SELECT display_name FROM feedback_actor_profiles WHERE account_id=? AND actor_hash=?').get(turn.account_id,actor);
  const {cleanName}=__m3;
  return cleanName(snapshot)||cleanName(profile?.display_name)||safeName(snapshot)||'飞书成员';
 }
 labels(){return {reasons:this.details.catalog.labels(),business_tags:Object.fromEntries(Object.entries(BUSINESS_TAGS).map(([k,v])=>[k,v.label]))};}
 read(turnId){
  const turn=this.details.target(turnId),row=this.db.prepare('SELECT * FROM feedback_shared_state WHERE turn_id=?').get(turnId);
  const latest=row&&this.db.prepare('SELECT actor_name FROM feedback_shared_revisions WHERE turn_id=? AND revision=?').get(turnId,row.revision);
  const count=this.db.prepare('SELECT (SELECT count(*) FROM feedback_shared_revisions WHERE turn_id=?)+(SELECT count(*) FROM feedback_public_quick_revisions WHERE turn_id=?) n').get(turnId,turnId).n;
  return {detail_id:row?'shared:'+turnId:null,revision:row?.revision??0,payload:row?JSON.parse(row.payload_json):empty(),
   field_versions:row?JSON.parse(row.field_versions_json):{},updated_at_ms:row?.updated_at_ms??null,
   updated_by:row?this.name(turn,row.updated_by,latest?.actor_name):null,history_count:Number(count),
   reason_labels:this.details.catalog.labels(),business_labels:this.labels().business_tags,current_signal:null,rating_event_id:null};
 }
 save(turnId,actorOpenId,input,{displayName}={}){
  const turn=this.details.target(turnId),actor=this.store.hashActor(turn.account_id,actorOpenId);
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['revision','changes','idempotency_key'].includes(k))||
   !Number.isSafeInteger(input.revision)||input.revision<0||typeof input.idempotency_key!=='string'||!/^[A-Za-z0-9_-]{16,80}$/.test(input.idempotency_key)||
   !input.changes||typeof input.changes!=='object'||Array.isArray(input.changes)||Object.keys(input.changes).some(k=>!FIELDS.includes(k)))throw new PortalError('invalid_body');
  const keys=Object.keys(input.changes).sort(),hash=createHash('sha256').update(JSON.stringify({revision:input.revision,changes:Object.fromEntries(keys.map(k=>[k,input.changes[k]]))})).digest('hex');
  return this.store._transaction(()=>{
   const replay=this.db.prepare('SELECT * FROM feedback_shared_revisions WHERE turn_id=? AND actor_hash=? AND idempotency_key=?').get(turnId,actor,input.idempotency_key);
   if(replay){if(replay.request_sha256!==hash)throw new PortalError('idempotency_conflict',409);return {revision:replay.revision,event_id:replay.event_id,duplicate:true,detail:this.read(turnId)};}
   const before=this.read(turnId);
   if(input.revision>before.revision)throw new PortalError('invalid_revision');
   const proposed=normalizeDetails({...before.payload,...input.changes},{knownReasons:this.details.catalog.known(before.payload.reasons)});
   if(keys.includes('case_links')){const key=__m4.key;const seen=new Set();proposed.case_links=proposed.case_links.filter(v=>{const k=key(v);if(seen.has(k))return false;seen.add(k);return true;});}
   if(proposed.reasons.some(code=>!this.details.catalog.active(code)&&!before.payload.reasons.includes(code)))throw new PortalError('invalid_reason');
   if(proposed.correction_verified&&!proposed.expected_answer.trim())throw new PortalError('invalid_verification');
   const changed=keys.filter(k=>!equal(before.payload[k],proposed[k]));
   const conflicts=changed.filter(k=>(before.field_versions[k]??0)>input.revision);
   if(input.changes.correction_verified===true&&!Object.hasOwn(input.changes,'expected_answer')&&(before.field_versions.expected_answer??0)>input.revision)conflicts.push('expected_answer');
   if(conflicts.length){const error=new PortalError('shared_conflict',409);error.fields=[...new Set(conflicts)];throw error;}
   if(changed.includes('expected_answer')&&input.changes.correction_verified!==true){proposed.correction_verified=false;if(before.payload.correction_verified&&!changed.includes('correction_verified'))changed.push('correction_verified');}
   if(!changed.length)return {revision:before.revision,duplicate:false,unchanged:true,detail:before};
   const revision=before.revision+1,versions={...before.field_versions};for(const k of changed)versions[k]=revision;
   const now=Math.max(Date.now(),(before.updated_at_ms??0)+1),event=randomUUID();
   const target=Object.fromEntries(['account_id','chat_id','thread_id','agent_id','primary_answer_message_id','chat_type','session_id','run_id','prompt_sha256','answer_sha256','patch_id'].map(k=>[k,turn[k]??null]));
   this.db.prepare('INSERT INTO feedback_shared_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(event,turnId,revision,input.revision,actor,safeName(displayName)||null,JSON.stringify(before.payload),JSON.stringify(proposed),JSON.stringify(changed),JSON.stringify(this.labels()),JSON.stringify(target),input.idempotency_key,hash,now);
   this.db.prepare('INSERT INTO feedback_shared_state VALUES(?,?,?,?,?,?) ON CONFLICT(turn_id) DO UPDATE SET revision=excluded.revision,payload_json=excluded.payload_json,field_versions_json=excluded.field_versions_json,updated_at_ms=excluded.updated_at_ms,updated_by=excluded.updated_by').run(turnId,revision,JSON.stringify(proposed),JSON.stringify(versions),now,actor);
   return {revision,event_id:event,duplicate:false,merged:before.revision!==input.revision,detail:this.read(turnId)};
  });
 }
 recordQuick(params,selection,result,previous){
  const turn=this.details.target(params.turnId),actor=this.store.hashActor(turn.account_id,params.actorOpenId);
  const prior=this.db.prepare('SELECT payload_json FROM feedback_public_quick_revisions WHERE turn_id=? AND actor_hash=? ORDER BY occurred_at_ms DESC,event_id DESC LIMIT 1').get(params.turnId,actor);
  if(prior)previous=JSON.parse(prior.payload_json);
  const safe={signal:selection.signal,reason:selection.reason??null,custom_reason:selection.customReason??null};
  const row=this.db.prepare('SELECT occurred_at_ms FROM feedback_detail_v2_revisions WHERE event_id=?').get(result.event_id);
  if(!row)throw new PortalError('revision_not_found',500);
  this.db.prepare('INSERT OR IGNORE INTO feedback_public_quick_revisions VALUES(?,?,?,?,?,?,?)').run(result.event_id,params.turnId,actor,null,JSON.stringify(previous),JSON.stringify(safe),row.occurred_at_ms);
 }
 history(turnId,actorOpenId){
  const turn=this.details.target(turnId),viewer=this.store.hashActor(turn.account_id,actorOpenId);
  const shared=this.db.prepare('SELECT * FROM feedback_shared_revisions WHERE turn_id=? ORDER BY revision DESC LIMIT 31').all(turnId).map(row=>{
   const labels=JSON.parse(row.labels_json);return {event_id:row.event_id,revision:row.revision,kind:'shared',origin:'shared',actor_name:this.name(turn,row.actor_hash,row.actor_name),is_me:viewer===row.actor_hash,
    before_payload:JSON.parse(row.before_json),payload:JSON.parse(row.payload_json),changed_fields:JSON.parse(row.changed_fields_json),reason_labels:labels.reasons,business_labels:labels.business_tags,occurred_at_ms:row.occurred_at_ms};
  });
  const quick=this.db.prepare('SELECT * FROM feedback_public_quick_revisions WHERE turn_id=? ORDER BY occurred_at_ms DESC LIMIT 31').all(turnId).map(row=>({event_id:row.event_id,revision:null,kind:'quick',origin:'card',actor_name:this.name(turn,row.actor_hash,row.actor_name),is_me:viewer===row.actor_hash,before_payload:JSON.parse(row.before_json),payload:JSON.parse(row.payload_json),occurred_at_ms:row.occurred_at_ms}));
  return [...shared,...quick].sort((a,b)=>b.occurred_at_ms-a.occurred_at_ms||b.event_id.localeCompare(a.event_id)).slice(0,31);
 }
}

export {
  SharedFeedbackStore,
  FIELDS,
};
