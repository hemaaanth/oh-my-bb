import {randomBytes} from 'node:crypto';
import {existsSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {afterEach,expect,it,vi} from 'vitest';
// @ts-expect-error Runtime modules ship as plain JavaScript.
import {prepareDesktop,prepareDrops,removeDrops} from '../docker/desktop.mjs';
afterEach(()=>vi.unstubAllGlobals());
it("keeps dropped files until the owning private display ends",()=>{
 const display={vncSocket:'/tmp/bb-vnc-'+randomBytes(16).toString('hex')+'.sock'},root=display.vncSocket+'.drops';
 try{
  prepareDrops(display);
  expect(statSync(root).mode&0o777).toBe(0o700);
  writeFileSync(root+'/fixture','file');
  prepareDrops(display);
  removeDrops({vncSocket:display.vncSocket+'/../different'});
  expect(readFileSync(root+'/fixture','utf8')).toBe('file');
 }finally{removeDrops(display);}
 expect(existsSync(root)).toBe(false);
});
it('maximizes the private browser before handoff and releases file chooser interception',async()=>{
 const calls:Array<{method:string;params:any}>=[];
 vi.stubGlobal('fetch',vi.fn(async()=>({json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:1234/browser'})})));
 const close=vi.fn();
 vi.stubGlobal('WebSocket',class{
  onopen?:()=>void;onmessage?:(event:{data:string})=>void;
  constructor(){queueMicrotask(()=>this.onopen?.());}
  close=close;
  send(data:string){const message=JSON.parse(data);calls.push(message);const result=message.method==='Target.getTargets'?{targetInfos:[{type:'page',targetId:'main'}]}:message.method==='Browser.getWindowForTarget'?{windowId:7}:message.method==='Target.attachToTarget'?{sessionId:'page'}:{};queueMicrotask(()=>this.onmessage?.({data:JSON.stringify({id:message.id,result})}));}
 });
 await prepareDesktop({port:1234});
 expect(calls.find(call=>call.method==='Browser.setWindowBounds')?.params).toEqual({windowId:7,bounds:{windowState:'maximized'}});
 expect(calls.find(call=>call.method==='Page.setInterceptFileChooserDialog')?.params).toEqual({enabled:false});expect(close).toHaveBeenCalledOnce();
});
