"use strict";
(function(root) {
    const PREFIX='feedback-draft-v1:',MAX_AGE=24*60*60*1000,MAX_SIZE=150000,MAX_ITEMS=5;
    class FeedbackDrafts {
        constructor(storage,now=()=>Date.now(),tabId){
            this.storage=storage;this.now=now;this.tabId=tabId??crypto.randomUUID();this.recovered=new Map();
        }
        prefix(scope){return /^[a-f0-9]{64}$/.test(scope??'')?PREFIX+scope+':':null;}
        key(scope){const prefix=this.prefix(scope);return prefix?prefix+this.tabId:null;}
        decode(raw){
            try {
                const value=raw&&raw.length<=MAX_SIZE?JSON.parse(raw):null;
                return value&&value.version===1&&Number.isSafeInteger(value.revision)&&value.payload&&typeof value.payload==='object'&&!Array.isArray(value.payload)&&typeof value.at==='number'&&value.at<=this.now()+60000&&this.now()-value.at<=MAX_AGE?value:null;
            }catch{return null;}
        }
        get(scope){
            const prefix=this.prefix(scope);if(!prefix||!this.storage)return null;
            try {
                const rows=[];
                for(let i=0;i<this.storage.length;i++){
                    const key=this.storage.key(i);if(!key?.startsWith(prefix))continue;
                    const raw=this.storage.getItem(key),value=this.decode(raw);if(value)rows.push({key,raw,value});
                }
                rows.sort((a,b)=>b.value.at-a.value.at);
                const selected=rows.find(row=>row.key===this.key(scope))??rows[0];
                if(!selected)return null;
                this.recovered.set(scope,{key:selected.key,raw:selected.raw});return selected.value;
            }catch{return null;}
        }
        put(scope,value){
            const key=this.key(scope);if(!key||!this.storage)return false;
            try {
                const encoded=JSON.stringify({version:1,at:this.now(),revision:value.revision,
                    payload:value.payload,base:value.request?.base?undefined:value.base,fields:value.fields,request:value.request??null,
                    blocked:value.blocked==='conflict'?'conflict':null});
                if(encoded.length>MAX_SIZE)return false;
                const entries=[];
                for(let i=0;i<this.storage.length;i++){
                    const candidate=this.storage.key(i);if(!candidate?.startsWith(PREFIX)||candidate===key)continue;
                    let at=0;try{at=JSON.parse(this.storage.getItem(candidate)).at??0;}catch{}
                    entries.push({key:candidate,at});
                }
                entries.sort((a,b)=>b.at-a.at);
                entries.forEach((item,index)=>{if(index>=MAX_ITEMS-1||this.now()-item.at>MAX_AGE)this.storage.removeItem(item.key);});
                this.storage.setItem(key,encoded);return true;
            }catch{return false;}
        }
        remove(scope){
            try {
                const key=this.key(scope);if(key)this.storage?.removeItem(key);
                // One tab's successful save must not erase another tab's
                // newer draft. Delete a recovered record only if unchanged.
                const prior=this.recovered.get(scope);
                if(prior&&this.storage?.getItem(prior.key)===prior.raw)this.storage.removeItem(prior.key);
                this.recovered.delete(scope);
            }catch{}
        }
    }
    if(typeof module==='object'&&module.exports)module.exports={FeedbackDrafts};
    else root.FeedbackDrafts=FeedbackDrafts;
})(typeof window==='object'?window:globalThis);
