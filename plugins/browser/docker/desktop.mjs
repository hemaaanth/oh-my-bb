import { mkdirSync, rmSync } from 'node:fs';

// The isolated display owns dropped files. A viewer can close before a form reads them.
const privateSocket = /^\/tmp\/bb-vnc-[a-f0-9]{32}\.sock$/;
export function prepareDrops(display) {
  if (privateSocket.test(display?.vncSocket)) {
    try { mkdirSync(display.vncSocket + '.drops', { mode: 0o700, recursive: true }); }
    catch { /* The desktop still works without file drops. */ }
  }
}
export function removeDrops(display) {
  if (privateSocket.test(display?.vncSocket)) rmSync(display.vncSocket + '.drops', { recursive: true, force: true });
}

export async function prepareDesktop(record){
  const version=await(await fetch('http://127.0.0.1:'+record.port+'/json/version',{signal:AbortSignal.timeout(5000)})).json();
  const endpoint=new URL(version.webSocketDebuggerUrl);if(!['127.0.0.1','localhost'].includes(endpoint.hostname))throw Error('Nonlocal desktop debugger refused');
  const socket=new WebSocket(endpoint),pending=new Map();let next=0;
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  const call=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{pending.delete(id);reject(Error('Desktop handoff preparation timed out'));},5000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
  socket.onmessage=event=>{const message=JSON.parse(event.data),job=pending.get(message.id);if(job){clearTimeout(job.timer);pending.delete(message.id);message.error?job.reject(Error(message.error.message)):job.resolve(message.result);}};
  try{const pages=(await call('Target.getTargets')).targetInfos.filter(target=>target.type==='page');
    if(pages[0]){const {windowId}=await call('Browser.getWindowForTarget',{targetId:pages[0].targetId});await call('Browser.setWindowBounds',{windowId,bounds:{windowState:'maximized'}});}
    for(const target of pages){
    const {sessionId}=await call('Target.attachToTarget',{targetId:target.targetId,flatten:true});
    try{await call('Page.setInterceptFileChooserDialog',{enabled:false},sessionId);}finally{await call('Target.detachFromTarget',{sessionId});}
  }}finally{socket.close();}
}
