'use strict';
const {pipeline}=require('node:stream/promises');
const {randomUUID}=require('node:crypto');

// IMAP SELECT changes state for the whole connection. Only one job can own it at a time.
function createPool(connect,{idleMs=90000,maxIdle=8}={}){
  const sessions=new Map();
  function discard(slot,graceful=false){
    clearTimeout(slot.timer);
    const client=slot.client;slot.client=null;
    if(!client)return;
    if(graceful&&client.usable)Promise.resolve().then(()=>client.logout()).catch(()=>client.close());
    else client.close();
  }
  function expire(slot){
    if(slot.pending||sessions.get(slot.key)!==slot)return;
    sessions.delete(slot.key);discard(slot,true);
  }
  function invalidate(id){
    for(const [key,slot] of sessions){
      if(slot.id!==id)continue;
      sessions.delete(key);slot.invalid=true;
      if(!slot.pending)discard(slot,true);
    }
  }
  function use(account,fn,{download=false,fresh=false,signal,inbox=false,search=false}={}){
    const key=JSON.stringify([account.id,download?'part':inbox?'inbox':search?'search':'normal']);
    let slot=sessions.get(key);
    if(!slot){slot={id:account.id,key,inbox,pending:0,tail:Promise.resolve()};sessions.set(key,slot);}
    clearTimeout(slot.timer);slot.pending++;
    const result=slot.tail.then(async()=>{
      if(slot.invalid)throw Error('账号已变更，请刷新');
      signal?.throwIfAborted();
      if(fresh||!slot.client?.usable){
        discard(slot);
        const client=await connect(account);
        if(slot.invalid){client.close();throw Error('账号已变更，请刷新');}
        slot.client=client;
        client.on('error',()=>{if(slot.client===client)discard(slot);});
        client.once('close',()=>{if(slot.client===client)slot.client=null;});
        try{await client.connect();}catch(e){discard(slot);throw e;}
      }
      if(slot.invalid||!slot.client?.usable)throw Error('邮箱连接已断开，请刷新');
      signal?.throwIfAborted();
      try{return await fn(slot.client);}catch(e){
        // Do not replay a command: the server may already have committed a change.
        discard(slot);throw e;
      }
    }).finally(()=>{
      if(--slot.pending)return;
      if(slot.invalid){discard(slot,true);return;}
      if(download||!slot.client){expire(slot);return;}
      sessions.delete(key);sessions.set(key,slot);
      slot.timer=setTimeout(()=>expire(slot),inbox?Math.max(idleMs,150000):search?20000:idleMs);slot.timer.unref?.();
      const idle=[...sessions.values()].filter(s=>!s.pending&&!s.inbox);
      while(idle.length>maxIdle)expire(idle.shift());
    });
    slot.tail=result.catch(()=>{});return result;
  }
  return {use,invalidate};
}

// Only ordinary multipart messages with unambiguous body parts use the fast path.
function planParts(root){
  if(!root?.childNodes?.length)return null;
  const body=[],files=[],inline=[];
  function visit(node){
    const type=String(node.type||'').toLowerCase();
    const filename=node.dispositionParameters?.filename||node.parameters?.name;
    const attached=String(node.disposition||'').toLowerCase()==='attachment';
    if(/^multipart\/(signed|encrypted|report)/.test(type)||type==='message/rfc822')return false;
    if(node.childNodes?.length)return !attached&&node.childNodes.every(visit);
    if(!/^\d+(\.\d+)*$/.test(node.part||''))return false;
    const item={part:node.part,type,filename,size:node.size,id:node.id};
    if(!attached&&!filename&&['text/plain','text/html'].includes(type))body.push(item);
    else if(!attached&&node.id&&/^image\/(png|gif|jpe?g|webp)$/.test(type)&&node.size<=524288)inline.push(item);
    else if(attached||filename||type.startsWith('image/'))files.push(item);
    else return false;
    return true;
  }
  if(!visit(root)||!body.length||!files.length||new Set(body.map(b=>b.type)).size!==body.length)return null;
  if(body.some(b=>b.size>4194304)||inline.length>12)return null;
  return {body,files,inline};
}
async function readPart(client,uid,item,maxBytes){
  const {content}=await client.download(String(uid),item.part,{uid:true,chunkSize:256*1024,maxBytes:maxBytes+1});
  if(!content)throw Error('服务器未返回所需邮件部分');
  const chunks=[];let total=0;
  for await(const chunk of content){total+=chunk.length;if(total>maxBytes)throw Error('正文过大');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
function createParts(){
  const tickets=new Map();
  function register(data){
    const key=randomUUID();tickets.set(key,data);
    while(tickets.size>2048)tickets.delete(tickets.keys().next().value);
    return key;
  }
  function forget(id){for(const [k,v] of tickets)if(v.accountId===id)tickets.delete(k);}
  async function read(client,meta,identity,stripTags){
    const plan=planParts(meta.bodyStructure);
    if(!plan||!identity.validity)return null;
    let html='',text='';const attachments=[];
    for(const item of plan.body){
      const data=await readPart(client,meta.uid,item,4194304);
      if(item.type==='text/html')html=data.toString('utf8');else text=data.toString('utf8');
    }
    if(!html&&!text)return null;
    for(const item of plan.inline){
      const cid=String(item.id).replace(/^<|>$/g,'');
      if(!cid||!html.includes('cid:'+cid)){plan.files.push(item);continue;}
      attachments.push({cid,contentType:item.type,content:await readPart(client,meta.uid,item,524288)});
    }
    const lazy=plan.files.map(item=>({filename:item.filename||'附件-'+item.part,contentType:item.type,size:item.size,
      ticket:register({...identity,part:item.part,filename:item.filename||'附件-'+item.part})}));
    return {html,text:text||stripTags(html),attachments,lazy};
  }
  async function stream(key,res,{findAccount,use,checkValidity}){
    const item=tickets.get(key),acc=item&&findAccount(item.accountId);
    if(!acc)return res.status(404).send('下载链接已过期，请重新打开邮件');
    const abort=new AbortController();
    const cancel=()=>{if(!res.writableFinished)abort.abort();};res.once('close',cancel);
    try{
      await use(acc,async client=>{
        checkValidity(await client.mailboxOpen(item.folder),item.validity);
        abort.signal.throwIfAborted();
        const {content,meta}=await client.download(String(item.uid),item.part,{uid:true,chunkSize:256*1024});
        if(!content)throw Error('附件已变更，请重新打开邮件');
        const name=String(meta?.filename||item.filename).replace(/[\x00-\x1f/\\]/g,'_');
        res.set('Content-Type','application/octet-stream');
        res.set('Cache-Control','no-store');
        res.set('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)));
        await pipeline(content,res,{signal:abort.signal});
      },{download:true,signal:abort.signal});
    }catch(e){
      if(!res.headersSent&&!res.destroyed)res.status(409).send('下载失败，请刷新后重新打开邮件');
      else if(!res.destroyed)res.destroy();
    }finally{res.off('close',cancel);}
  }
  return {read,stream,forget};
}
module.exports={createPool,createParts,planParts};
