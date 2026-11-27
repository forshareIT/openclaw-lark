// @ts-nocheck
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PortalError } from './portal-store.js';
const digest=v=>createHash('sha256').update(v).digest('hex');
function privateDirectory(directory){
 try{fs.mkdirSync(directory,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
 const st=fs.lstatSync(directory);if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)!==0)throw new PortalError('entry_storage_unavailable',503);
}
function loadKey(databasePath){
 const file=path.join(path.dirname(fs.realpathSync(databasePath)),'feedback-portal-entry.key');let fd;
 try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);}
 catch(e){
  if(e.code!=='ENOENT')throw e;
  try{const created=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);try{fs.writeFileSync(created,randomBytes(32));fs.fsyncSync(created);}finally{fs.closeSync(created);}}catch(error){if(error.code!=='EEXIST')throw error;}
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 }
 try{const st=fs.fstatSync(fd),key=fs.readFileSync(fd);if(!st.isFile()||(st.mode&0o077)!==0||key.length!==32)throw new PortalError('entry_storage_unavailable',503);return key;}finally{fs.closeSync(fd);}
}
function tokenFor(key,publicUrl,turn){return 'e1.'+createHmac('sha256',key).update('entry-v1\0'+publicUrl+'\0'+turn.account_id+'\0'+turn.turn_id).digest('base64url');}
function matches(key,publicUrl,turn,token){const wanted=tokenFor(key,publicUrl,turn);return typeof token==='string'&&token.length===wanted.length&&timingSafeEqual(Buffer.from(token),Buffer.from(wanted));}
class EntryInbox{
 constructor(databasePath,publicUrl,key=loadKey(databasePath),now=Date.now){
  this.key=key;this.now=now;this.publicUrl=publicUrl;const parent=path.join(path.dirname(fs.realpathSync(databasePath)),'feedback-portal-entry-inbox');privateDirectory(parent);this.directory=path.join(parent,digest(publicUrl).slice(0,16));privateDirectory(this.directory);
 }
 prefix(turnId){return digest(turnId).slice(0,16)+'-';}
 file(id){if(!/^[a-f0-9]{16}-[a-f0-9]{64}$/.test(id))throw new PortalError('entry_expired',409);return path.join(this.directory,id+'.json');}
 mac(body){return createHmac('sha256',this.key).update('entry-receipt-v1\0'+JSON.stringify(body)).digest('hex');}
 readFile(file){
  let fd;try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(fd);if(!st.isFile()||(st.mode&0o077)!==0||st.size>8192)return null;const value=JSON.parse(fs.readFileSync(fd,'utf8'));if(!value||!value.body||typeof value.mac!=='string'||value.mac.length!==64||!timingSafeEqual(Buffer.from(value.mac),Buffer.from(this.mac(value.body))))return null;return value.body;}catch{return null;}finally{if(fd!==undefined)fs.closeSync(fd);}
 }
 writeExclusive(file,body){
  const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,JSON.stringify({body,mac:this.mac(body)}));}finally{fs.closeSync(fd);}
 }
 prune(){
  const files=fs.readdirSync(this.directory).filter(n=>/^(?:error-)?[a-f0-9-]+\.json$/.test(n));
  for(const name of files){const file=path.join(this.directory,name),body=this.readFile(file);if(body&&body.expires+3600000<=this.now()){try{fs.unlinkSync(file);}catch{}try{fs.unlinkSync(file+'.used');}catch{}}}
  return fs.readdirSync(this.directory).filter(n=>n.endsWith('.json')).length;
 }
 record(turn,context,eventKey,actorKey,name,proof){
  const id=this.prefix(turn.turn_id)+digest(turn.account_id+'\0'+turn.turn_id+'\0'+eventKey),file=this.file(id),old=this.readFile(file);if(old)return old.id;
  if(fs.readdirSync(this.directory).length>=4096&&this.prune()>=4096)throw new PortalError('entry_busy',429);
  const body={schema:1,id,turnId:turn.turn_id,accountId:turn.account_id,actorOpenId:context.actorId,actorKey,name,...(proof?{proof}:{}),created:this.now(),expires:this.now()+120000};
  try{this.writeExclusive(file,body);}catch(e){if(e.code!=='EEXIST')throw e;const existing=this.readFile(file);if(!existing)throw new PortalError('entry_storage_unavailable',503);}
  try{fs.unlinkSync(path.join(this.directory,'error-'+digest(turn.turn_id)+'.json'));}catch{}
  return id;
 }
 get(id){
  let body;try{body=this.readFile(this.file(id));}catch{return null;}
  if(!body||body.schema!==1||body.id!==id||body.expires<=this.now())return null;
  const used=this.readFile(this.file(id)+'.used');return {...body,...(used?{consumedBy:used.flowId}:{})};
 }
 list(turnId,flowId){
  const prefix=this.prefix(turnId),values=[];
  for(const name of fs.readdirSync(this.directory)){if(!name.startsWith(prefix)||!name.endsWith('.json'))continue;const value=this.get(name.slice(0,-5));if(value&&value.turnId===turnId&&(!value.consumedBy||value.consumedBy===flowId))values.push(value);}
  return values.sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id)).slice(-16);
 }
 consume(id,flowId){
  const body=this.get(id);if(!body)throw new PortalError('entry_expired',409);
  const file=this.file(id)+'.used';try{this.writeExclusive(file,{schema:1,flowId,expires:body.expires});}catch(e){if(e.code!=='EEXIST')throw e;const used=this.readFile(file);if(!used||used.flowId!==flowId)throw new PortalError('entry_claimed',409);}
 }
 reject(turnId,code,reference){
  const file=path.join(this.directory,'error-'+digest(turnId)+'.json');try{fs.unlinkSync(file);}catch{}
  this.writeExclusive(file,{schema:1,turnId,code,reference,expires:this.now()+120000});
 }
 diagnostic(turnId){const value=this.readFile(path.join(this.directory,'error-'+digest(turnId)+'.json'));return value&&value.expires>this.now()?{reference:value.reference,code:value.code}:null;}
}
function signForDatabase(storagePath,publicUrl,turnId){
 let databasePath=storagePath;if(!path.isAbsolute(databasePath??'')){if(!process.env.OPENCLAW_STATE_DIR)return null;databasePath=path.resolve(process.env.OPENCLAW_STATE_DIR,databasePath||'openclaw-lark/feedback.sqlite');}
 if(!fs.existsSync(databasePath))return null;let db;try{db=new DatabaseSync(databasePath,{readOnly:true});const turn=db.prepare('SELECT account_id,turn_id FROM turns WHERE turn_id=?').get(turnId);return turn?tokenFor(loadKey(databasePath),publicUrl,turn):null;}finally{db?.close();}
}

export {
  EntryInbox,
  loadKey,
  tokenFor,
  matches,
  signForDatabase,
};
