import {randomBytes} from 'node:crypto';

/** All transitions are synchronous. A pending upgrade occupies the same slot as a live pair. */
export class ViewerLease {
 private current: string|null=null;
 private generation=0;
 private connection: {cancel:()=>void}|null=null;
 private ticket: {secret:string;generation:number;expires:number}|null=null;
 owns(secret:unknown){return typeof secret==='string'&&secret===this.current;}
 private replace(){this.revoke();this.current=randomBytes(32).toString('base64url');return this.current;}
 acquire(takeover=false,ticket?:string){
  if(ticket){
   const issued=this.ticket;
   if(!issued||issued.secret!==ticket||issued.generation!==this.generation||issued.expires<=Date.now())return null;
   return this.replace();
  }
  return !this.current||takeover?this.replace():null;
 }
 transfer(secret:unknown,expires=Date.now()+30000){
  if(!this.owns(secret)||expires<=Date.now())return null;
  if(!this.ticket||this.ticket.expires<=Date.now())this.ticket={secret:randomBytes(32).toString('base64url'),generation:this.generation,expires};
  return this.ticket.secret;
 }
 release(secret:unknown){if(this.owns(secret))this.revoke();}
 reserve(secret:unknown,cancel:()=>void){
  if(!this.owns(secret)||this.connection)return null;
  const connection={cancel};this.connection=connection;
  return {current:()=>this.owns(secret)&&this.connection===connection,done:()=>{if(this.connection===connection)this.connection=null;}};
 }
 revoke(){
  this.current=null;this.generation++;this.ticket=null;
  const old=this.connection;this.connection=null;old?.cancel();
 }
}

export const viewerPage=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote desktop</title><link rel="license" href="/licenses"><style>html,body,#desktop{margin:0;width:100%;height:100%;overflow:hidden;background:#09090b;color:#ddd;font:14px system-ui}#desktop{display:grid;place-items:center}iframe{width:100%;height:100%;border:0}#placeholder{text-align:center}button,a{padding:8px;margin:6px;cursor:pointer}a{color:inherit}#tools{position:fixed;right:8px;top:8px}#tools[hidden]{display:none}</style><div id="desktop"><div id="placeholder"><p id="status" role="status">Connecting…</p><button id="return" hidden>View here</button></div></div><div id="tools" hidden><a id="popout" target="_blank" rel="noopener noreferrer" aria-disabled="true">Pop out</a><button id="fullscreen">Fullscreen</button></div><script src="/bb-desktop-start.js"></script></html>`;

/** BB Desktop Viewer v1: capability readiness goes only to the exact trusted parent. */
export function viewerScript(appOrigins:readonly string[]){return `
const allowedParentOrigins=${JSON.stringify(appOrigins)},fragment=location.hash.slice(1),parts=fragment.split('&'),token=parts[0],parameters=new URLSearchParams(parts.slice(1).join('&')),ticket=parameters.get('ticket'),declaredParentOrigin=parameters.get('parentOrigin'),parentOrigin=allowedParentOrigins.includes(declaredParentOrigin)?declaredParentOrigin:null;
history.replaceState(null,'',location.pathname);
const desktop=document.querySelector('#desktop'),placeholder=document.querySelector('#placeholder'),status=document.querySelector('#status'),returnButton=document.querySelector('#return'),popout=document.querySelector('#popout');
let lease=null,child=null,ended=false,busy=false,initialized,prepared=null,preparing=null;
function notify(state,extra={}){if(parent!==window&&parentOrigin)parent.postMessage({protocol:'bb-desktop-v1',state,...extra},parentOrigin)}
function clearTransfer(){prepared=null;preparing=null;popout.removeAttribute('href');popout.setAttribute('aria-disabled','true')}
function retire(message='Viewing elsewhere'){clearTransfer();child?.remove();child=null;desktop.replaceChildren(placeholder);status.textContent=message;returnButton.hidden=ended;notify('elsewhere')}
async function command(action,extra={}){const response=await fetch('/viewer-lease',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({action,lease,...extra})});if(response.status===403){ended=true;lease=null;retire('Session ended');throw Error('Session ended')}if(!response.ok)throw Error('Viewer unavailable');return response.json()}
// A Browser panel supplies its own toolbar and must not show a login redirect.
const panel=parent!==window&&parentOrigin&&parameters.get('panel')==='1';
function observeFrame(frame){
 if(frame!==child)return;
 const doc=frame.contentDocument,tools=doc?.querySelector('#tools');
 if(!tools)return;
 tools.style.setProperty('display','none','important');
 const timer=setInterval(()=>{
   if(child!==frame){clearInterval(timer);return;}
   const videos=[...doc.querySelectorAll('video.stripe')],canvas=doc.querySelector('#screen');
   if(doc.querySelector('#status')?.style.display!=='none'||!(videos.length?videos.every(v=>v.readyState>=2):canvas?.width>300))return;
   clearInterval(timer);notify('frame');
 },100);
}
function show(secret){
 if(child&&lease===secret)return;
 clearTransfer();child?.remove();lease=secret;
 child=document.createElement('iframe');child.title='Desktop stream';
 child.allow='clipboard-read; clipboard-write';child.referrerPolicy='no-referrer';
 if(panel)child.onload=event=>observeFrame(event.currentTarget);
 // voxl copies only "token" onto drop requests. Bind it to this exact viewer.
 child.src='/view?'+new URLSearchParams({token:token+'.'+lease});
 desktop.replaceChildren(child);notify('viewing');
 if(!panel)void prepare().catch(()=>{});
}
async function acquire(takeover=false){if(busy)return;busy=true;try{const result=await command('acquire',{takeover,...(!takeover&&ticket?{ticket}:{})});if(result.lease)show(result.lease);else retire()}catch(error){retire(error.message)}finally{busy=false}}
async function check(){if(!lease||ended)return;const expected=lease;try{const result=await command('status');if(expected===lease&&!result.current){lease=null;retire()}}catch{/* A failed poll never acquires or returns ownership. */}}
async function prepare(){
 if(!lease||ended)throw Error('Use View here first');
 if(prepared&&prepared.expires>Date.now())return prepared;
 if(preparing)return preparing;
 const expected=lease,task=(async()=>{
  const result=await command('transfer');
  if(lease!==expected||ended||!result.ticket||!Number.isFinite(result.expires)||result.expires<=Date.now())throw Error('Transfer expired');
  prepared={url:location.origin+'/#'+token+'&ticket='+result.ticket,expires:result.expires};
  popout.href=prepared.url;popout.setAttribute('aria-disabled','false');notify('ready',prepared);return prepared;
 })();
 preparing=task;try{return await task}finally{if(preparing===task)preparing=null}
}
async function transfer(){await initialized;return prepare()}
popout.onclick=event=>{if(!prepared||prepared.expires<=Date.now()){event.preventDefault();status.textContent='Session link not ready. Use View here first.'}};
returnButton.onclick=()=>acquire(true);document.querySelector('#fullscreen').onclick=()=>desktop.requestFullscreen?.();document.querySelector('#tools').hidden=parent!==window;
addEventListener('message',async event=>{if(event.source!==parent||event.origin!==parentOrigin||event.data?.protocol!=='bb-desktop-v1'||typeof event.data.id!=='string')return;const {id,action}=event.data;try{await initialized;let result={};if(panel&&action==='keyboard'){child?.contentDocument?.querySelector('#kb-btn')?.click();return;}if(action==='transfer')result=await transfer();else if(action==='accept'&&typeof event.data.ticket==='string'){const acquired=await command('acquire',{ticket:event.data.ticket});if(!acquired.lease)throw Error('Transfer expired');show(acquired.lease)}else if(action==='takeover')await acquire(true);else if(action==='release'){await command('release');lease=null;retire()}else return;event.source.postMessage({protocol:'bb-desktop-v1',id,...result},event.origin)}catch(error){event.source.postMessage({protocol:'bb-desktop-v1',id,error:error.message},event.origin)}});
addEventListener('focus',check);document.addEventListener('visibilitychange',()=>{if(!document.hidden)void check()});setInterval(check,1000);
addEventListener('pagehide',()=>{if(lease)void fetch('/viewer-lease',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({action:'release',lease})}).catch(()=>{})});
if(/^[A-Za-z0-9_-]{43}$/.test(token))initialized=acquire();else{ended=true;retire('Session ended')}
`;}
