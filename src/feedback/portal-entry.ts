// @ts-nocheck
import * as __m5 from './portal-settings.js';
import * as __m6 from './store.js';
import * as __m7 from './portal-callback-context.js';
import { randomBytes, createHash } from 'node:crypto';
import { PortalError } from './portal-store.js';
const digest=v=>createHash('sha256').update(v).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
import { cleanName } from './portal-entry-names.js';
function cookie(req,name){return (req.headers.cookie??'').split(';').map(v=>v.trim()).find(v=>v.startsWith(name+'='))?.slice(name.length+1)??'';}
import { EntryInbox, loadKey, tokenFor, matches } from './portal-entry-inbox.js';
class PortalEntry{
 constructor({store,resolveStore,publicUrl,identity,settingsFor,now=Date.now}){
  this._store=store;this._resolveStore=resolveStore;this.publicUrl=publicUrl;this.origin=new URL(publicUrl).origin;this.path=new URL(publicUrl).pathname;
  this.identity=identity;this.settingsFor=settingsFor;this.now=now;this.key=loadKey(store.databasePath);
  this.prefix='fb_entry_'+digest(publicUrl).slice(0,12);this.names=new Map();this.nameLookups=new Map();this.flows=new Map();this.sessions=new Map();this.claims=new Map();
  store.db.exec('CREATE TABLE IF NOT EXISTS feedback_shared_authorship(event_id TEXT PRIMARY KEY REFERENCES feedback_shared_revisions(event_id) ON DELETE CASCADE,identity_source TEXT NOT NULL)');
  store.db.prepare("INSERT OR IGNORE INTO feedback_extension_schema VALUES('native_entry',1)").run();
  this.inbox=new EntryInbox(store.databasePath,publicUrl,this.key,()=>this.now());
  this.unregister=__m5.registerPortalLinkBuilder(publicUrl,turnId=>{
   const active=this.store;
   if(!active||active.closed)return null;
   try{const turn=active.getTurn(turnId);return turn?this.token(turn):null;}
   catch(err){if(err?.code==='store_closed')return null;throw err;}
  });
 }
 get store(){
  if(this._store&&!this._store.closed)return this._store;
  const next=this._resolveStore?.();
  if(next&&!next.closed)this._store=next;
  return this._store;
 }
 prune(){for(const map of [this.names,this.flows,this.sessions,this.claims])for(const [key,item] of map)if(item.expires<=this.now())map.delete(key);}
 token(turn){return tokenFor(this.key,this.publicUrl,turn);}
 verify(turn,value){return matches(this.key,this.publicUrl,turn,value);}
 requireLink(req,turn){if(!this.verify(turn,req.headers['x-feedback-entry']))throw new PortalError('entry_invalid',401);}
 actorKey(turn,id){return this.store.hashActor(turn.account_id,id);}
 profile(turn,id){return this.store.db.prepare('SELECT display_name FROM feedback_actor_profiles WHERE account_id=? AND actor_hash=?').get(turn.account_id,this.actorKey(turn,id))?.display_name??'';}
 record(turn,context,eventKey){this.prune();return this.inbox.record(turn,context,eventKey,this.actorKey(turn,context.actorId),cleanName(context.actorName)||cleanName(this.profile(turn,context.actorId)));}
 cookieName(account,turnId){return this.prefix+'_'+digest(account+'\0'+turnId).slice(0,16);}
 flowCookie(req,turn){const launch=req.headers['x-feedback-entry-launch'];if(typeof launch!=='string'||!/^[A-Za-z0-9_-]{16,80}$/.test(launch))throw new PortalError('invalid_body');return this.prefix+'_flow_'+digest(turn.turn_id+'\0'+launch).slice(0,12);}
 viewer(req,account,turnId){
  this.prune();const raw=cookie(req,this.cookieName(account,turnId));if(!raw)return null;const session=this.sessions.get(digest(raw));
  return session&&session.accountId===account&&session.entryTurnId===turnId?{...session,sharedOnly:true,identitySource:'card_callback'}:null;
 }
 flow(req,res,turn){
  const name=this.flowCookie(req,turn),prior=cookie(req,name);let value=prior&&this.flows.get(digest(prior));
  if(value&&value.turnId===turn.turn_id)return value;
  if(this.flows.size>=512)throw new PortalError('entry_busy',429);
  const raw=secret();value={id:digest(raw),csrf:secret(),turnId:turn.turn_id,expires:this.now()+300000};this.flows.set(value.id,value);
  res.setHeader('Set-Cookie',`${name}=${raw}; Path=${this.path}; Secure; HttpOnly; SameSite=Lax; Max-Age=300`);return value;
 }
 async authorize(viewer,turn){
  if(viewer.sharedOnly&&viewer.entryTurnId!==turn.turn_id)return false;
  if(viewer.sharedOnly&&viewer.cardProof?.kind==='signed_card_click'&&viewer.cardProof.turnId===turn.turn_id)return true;
  return this.identity.authorize(viewer,turn,this.store);
 }
 async refreshName(viewer,turn){
  // The caller has already authorized this existing session for this answer.
  // Replace display metadata only: never actor, proof, CSRF, expiry or target.
  if(!viewer.sharedOnly||cleanName(viewer.displayName))return viewer;
  const key='actor:'+this.actorKey(turn,viewer.actorOpenId);let name=cleanName(this.profile(turn,viewer.actorOpenId));
  if(!name){
   let cached=this.names.get(key);
   if(!cached||cached.expires<=this.now()){
    let pending=this.nameLookups.get(key);
    if(!pending){
     pending=(async()=>{let value='';try{const names=await this.identity.entryNames?.(turn,this.store,[{actorOpenId:viewer.actorOpenId}]);value=cleanName(names?.[viewer.actorOpenId]);}catch{}
      const item={name:value,expires:this.now()+(value?300000:30000)};this.names.set(key,item);return item;})();
     this.nameLookups.set(key,pending);
    }
    try{cached=await pending;}finally{if(this.nameLookups.get(key)===pending)this.nameLookups.delete(key);}
   }
   name=cached.name;
  }
  if(name){
   viewer={...viewer,displayName:name};
   for(const session of this.sessions.values())if(session.accountId===viewer.accountId&&session.actorOpenId===viewer.actorOpenId)session.displayName=name;
   if(this.settingsFor(turn.account_id).identity?.display!=='none')try{this.store.upsertActorProfile({accountId:turn.account_id,actorOpenId:viewer.actorOpenId,displayName:name,observedAtMs:this.now()});}catch{}
  }
  return viewer;
 }
 async list(req,res,turn){
  this.prune();this.requireLink(req,turn);const flow=this.flow(req,res,turn);
  const grants=this.inbox.list(turn.turn_id,flow.id);for(const v of grants)v.name=cleanName(v.name)||this.names.get(v.id)?.name||cleanName(this.profile(turn,v.actorOpenId));
  if(grants.some(v=>!v.name)&&this.identity.entryNames){
   try{const names=await this.identity.entryNames(turn,this.store,grants.filter(v=>!v.name));for(const v of grants)if(!v.name){v.name=cleanName(names[v.actorOpenId]);if(v.name)this.names.set(v.id,{name:v.name,expires:v.expires});}}catch{/* identity stays bound to the callback even if optional names are unavailable */}
  }
  return {...(!grants.length&&this.inbox.diagnostic(turn.turn_id)?{diagnostic:this.inbox.diagnostic(turn.turn_id)}:{}),csrf:flow.csrf,identity_scope:digest(this.publicUrl+'\0'+turn.account_id),actors:grants.map(v=>({grant_id:v.id,actor_key:v.actorKey,name:v.name||'飞书成员 · '+v.actorOpenId.slice(-6)})),expires_in:120};
 }
 async claim(req,res,turn,input){
  this.prune();this.requireLink(req,turn);
  const flowRaw=cookie(req,this.flowCookie(req,turn)),flow=this.flows.get(digest(flowRaw));
  if(req.headers.origin!==this.origin||!flow||flow.turnId!==turn.turn_id||req.headers['x-feedback-entry-csrf']!==flow.csrf)throw new PortalError('request_not_authorized',403);
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>k!=='grant_id')||typeof input.grant_id!=='string')throw new PortalError('invalid_body');
  const grant=this.inbox.get(input.grant_id);if(!grant||grant.turnId!==turn.turn_id||grant.accountId!==turn.account_id)throw new PortalError('entry_expired',409);
  if(grant.consumedBy&&grant.consumedBy!==flow.id)throw new PortalError('entry_claimed',409);
  const viewer={accountId:grant.accountId,actorOpenId:grant.actorOpenId,displayName:cleanName(grant.name)||this.names.get(grant.id)?.name||cleanName(this.profile(turn,grant.actorOpenId))||'飞书成员 · '+grant.actorOpenId.slice(-6),sharedOnly:true,identitySource:'card_callback',entryTurnId:turn.turn_id,...(grant.proof?{cardProof:grant.proof}:{})};
  let permitted;try{permitted=await this.authorize(viewer,turn);}catch{throw new PortalError('access_check_unavailable',503);}
  if(!permitted)throw new PortalError('access_denied',403);
  const key=flow.id+':'+grant.id;let claim=this.claims.get(key);
  if(!claim){
   if(this.sessions.size>=4096)throw new PortalError('entry_busy',429);
   this.inbox.consume(grant.id,flow.id);const raw=secret(),expires=this.now()+3600000;this.sessions.set(digest(raw),{...viewer,csrf:secret(),expires});claim={raw,expires};this.claims.set(key,claim);
  }
  res.setHeader('Set-Cookie',`${this.cookieName(turn.account_id,turn.turn_id)}=${claim.raw}; Path=${this.path}; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`);
  return {confirmed:true,actor_key:grant.actorKey,name:viewer.displayName};
 }
 annotate(items){return items.map(item=>{const row=this.store.db.prepare('SELECT identity_source FROM feedback_shared_authorship WHERE event_id=?').get(item.event_id);return row?{...item,identity_source:row.identity_source}:item;});}
 save(shared,turn,viewer,input){return this.store._transaction(()=>{const saved=shared.save(turn.turn_id,viewer.actorOpenId,input,{displayName:viewer.displayName});if(saved.event_id&&!saved.duplicate)this.store.db.prepare('INSERT INTO feedback_shared_authorship VALUES(?,?)').run(saved.event_id,'card_callback');return saved;});}
 close(){this.unregister?.();for(const map of [this.names,this.nameLookups,this.flows,this.sessions,this.claims])map.clear();}
}
function handlePortalEntryAction(data,cfg,accountId,context,logger){
 let value=data?.action?.value;if(typeof value==='string')try{value=JSON.parse(value);}catch{return undefined;}
 if(value?.action!=='openclaw_feedback_open')return undefined;
 const reference='fb-entry-'+randomBytes(4).toString('hex');let inbox,turn,linked=false;
 const fields={reference,has_actor:Boolean(context.actorId),open_id:context.actorIdType==='open_id',has_chat:Boolean(context.chatId),has_message:Boolean(context.answerMessageId),has_provider_id:Boolean(context.providerEventId||data.token)};
 try{
  const {getFeedbackStore,resolveFeedbackConfig}=__m6,settings=resolveFeedbackConfig(cfg,accountId);
  if(!settings.enabled||!settings.portal.enabled)throw new PortalError('feedback_disabled',403);
  const store=getFeedbackStore({cfg,feedbackConfig:settings,accountId});turn=store.getTurn(value.turn_id);if(!turn)throw new PortalError('target_not_found',404);
  const key=loadKey(store.databasePath);inbox=new EntryInbox(store.databasePath,settings.portal.publicUrl,key);
  if(!matches(key,settings.portal.publicUrl,turn,value.entry))throw new PortalError('invalid_entry_link',403);linked=true;
  if(context.actorIdType!=='open_id'||!context.actorId||!context.chatId||!context.answerMessageId)throw new PortalError('invalid_entry_context',400);
  const resolved=__m7.resolveCardContext(store,settings,accountId,value.turn_id,context,value.entry,{requireSignature:true});
  const eventKey=context.providerEventId||data.token||secret(),profile=store.db.prepare('SELECT display_name FROM feedback_actor_profiles WHERE account_id=? AND actor_hash=?').get(turn.account_id,store.hashActor(turn.account_id,context.actorId));
  inbox.record(turn,context,eventKey,store.hashActor(turn.account_id,context.actorId),cleanName(context.actorName)||cleanName(profile?.display_name),resolved.proof);
  logger?.info?.('feedback entry callback '+JSON.stringify({...fields,stage:'stored',forwarded:Boolean(resolved.proof?.forwarded)}));
  return {toast:{type:'info',content:'已确认点击身份，正在打开反馈页面'}};
 }catch(error){
  const allowed=new Set(['feedback_disabled','target_not_found','invalid_entry_link','invalid_entry_context','turn_context_mismatch','turn_not_found','entry_busy','entry_storage_unavailable']);
  const code=allowed.has(error?.code)?error.code:'entry_callback_failed';
  if(linked&&turn&&inbox)try{inbox.reject(turn.turn_id,code,reference);}catch{}
  logger?.warn?.('feedback entry callback '+JSON.stringify({...fields,stage:'rejected',code}));
  return {toast:{type:'warning',content:'反馈身份确认暂未完成，请查看页面诊断信息'}};
 }
}

export {
  PortalEntry,
  handlePortalEntryAction,
};
