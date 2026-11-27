'use strict';
(() => {
 const $=id=>document.getElementById(id);
 class FeedbackEntry{
  constructor(turn){
   this.turn=turn;this.launch=crypto.randomUUID().replaceAll('-','');this.url=new URL('api/entry/'+encodeURIComponent(turn),location.href);
   const values=new URLSearchParams(location.hash.slice(1)),incoming=values.get('entry');this.fresh=Boolean(incoming);
   try{this.storage=sessionStorage;this.memory=localStorage;}catch{}
   this.storageKey='feedback-entry:'+location.origin+location.pathname+':'+turn;
   let token=incoming;try{token??=this.storage?.getItem(this.storageKey);}catch{}
   this.token=/^e1\.[A-Za-z0-9_-]{43}$/.test(token??'')?token:null;
   try{if(this.token)this.storage?.setItem(this.storageKey,this.token);}catch{}
   if(incoming)history.replaceState(null,'',location.pathname+location.search);
  }
  headers(){return this.token?{'X-Feedback-Entry':this.token}:{};}
  async call(options={}){
   const response=await fetch(this.url,{credentials:'same-origin',cache:'no-store',...options,headers:{...this.headers(),'X-Feedback-Entry-Launch':this.launch,...options.headers}});
   const data=await response.json();if(!response.ok)throw Object.assign(new Error(data.error),{code:data.error,status:response.status});return data;
  }
  async choose(data,actor){
   const result=await this.call({method:'POST',headers:{'Content-Type':'application/json','X-Feedback-Entry-CSRF':data.csrf},body:JSON.stringify({grant_id:actor.grant_id})});
   try{this.memory?.setItem('feedback-entry-actor:'+data.identity_scope,result.actor_key);}catch{}
   this.fresh=false;$('entry-panel').hidden=true;return result;
  }
  async confirm(){
   if(!this.token)throw Object.assign(new Error('entry_invalid'),{code:'entry_invalid'});
   if(this.waiting)return this.waiting;
   this.waiting=this.perform();try{return await this.waiting;}finally{this.waiting=null;}
  }
  async perform(){
   $('login-panel').hidden=true;$('status').textContent='';$('entry-panel').hidden=false;$('entry-actors').replaceChildren();$('entry-hint').textContent='正在确认卡片点击身份…';$('retry-entry').hidden=true;$('entry-diagnostics').hidden=true;
   for(let attempt=0;attempt<32;attempt++){
    const data=await this.call();if(data.diagnostic){$('entry-hint').textContent='卡片身份确认未完成，请回原卡片重试。';$('entry-diagnostics').hidden=false;$('entry-diagnostic-text').textContent=JSON.stringify(data.diagnostic,null,2);$('retry-entry').hidden=false;throw Object.assign(new Error(data.diagnostic.code),{code:data.diagnostic.code});}let remembered;try{remembered=this.memory?.getItem('feedback-entry-actor:'+data.identity_scope);}catch{}
    const selected=data.actors.find(v=>v.actor_key===remembered);
    if(selected)return this.choose(data,selected);
    if(data.actors.length){
     $('entry-hint').textContent='请确认当前填写人。身份来自刚才的卡片点击，此浏览器会记住你的选择。';
     return new Promise((resolve,reject)=>{
      let update,expiry;const finish=(fn,value)=>{clearInterval(update);clearTimeout(expiry);fn(value);};
      const draw=()=>{
       $('entry-actors').replaceChildren();
       for(const actor of data.actors){const button=document.createElement('button');button.type='button';button.className='secondary';button.textContent='以 '+actor.name+' 继续';button.addEventListener('click',async()=>{for(const b of $('entry-actors').querySelectorAll('button'))b.disabled=true;try{finish(resolve,await this.choose(data,actor));}catch(e){$('entry-hint').textContent='身份确认暂未完成，请重试原卡片入口。';$('retry-entry').hidden=false;finish(reject,e);}});$('entry-actors').append(button);}
      };draw();
      // A second member's callback may arrive after the page opens. Keep the
      // confirmation choices current instead of selecting the last click.
      update=setInterval(async()=>{if($('entry-panel').hidden){clearInterval(update);return;}try{const fresh=await this.call();if(JSON.stringify(fresh.actors)!==JSON.stringify(data.actors)){data.actors=fresh.actors;data.csrf=fresh.csrf;draw();}}catch{}},1000);
      expiry=setTimeout(()=>{if(!$('entry-panel').hidden){$('entry-hint').textContent='本次卡片确认已过期，请回原卡片重新点击“补充详情”。';$('entry-actors').replaceChildren();$('retry-entry').hidden=false;finish(reject,Object.assign(new Error('entry_expired'),{code:'entry_expired'}));}},120000);
     });
    }
    await new Promise(resolve=>setTimeout(resolve,500));
   }
   $('entry-hint').textContent='尚未收到卡片点击身份。请回原卡片重试；旧转发卡片请重新转发。直接分享网页地址不会产生身份回调。';$('entry-diagnostics').hidden=false;$('entry-diagnostic-text').textContent=JSON.stringify({code:'entry_callback_not_received'},null,2);$('retry-entry').hidden=false;throw Object.assign(new Error('entry_callback_not_received'),{code:'entry_callback_not_received'});
  }
 }
 window.FeedbackEntry=FeedbackEntry;
})();
