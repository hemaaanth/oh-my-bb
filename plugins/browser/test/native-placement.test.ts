import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {expect,it} from 'vitest';
const source=readFileSync('docker/trusted-browser.mjs','utf8');
const functions=source.slice(source.indexOf('function displayMode()'),source.indexOf('function privateDisplayServer()'))+source.slice(source.indexOf('function withNativeBrowser('),source.indexOf('function stateMarkerPath('));
type Seat={session?:boolean;locked?:boolean;dpms?:boolean;recentRemote?:boolean};
const placementContext=(mode:string,remote:boolean,seat:Seat={},running:unknown=null,leased=true)=>{
 const launched:string[]=[],moves:unknown[]=[];
 const context:any={
  setting:()=>mode,env:{},which:()=>'/fixture/bb',
  spawnSync:(command:string)=>({stdout:command==='hyprctl'?JSON.stringify([{name:'DP-1',disabled:false,dpmsStatus:seat.dpms??true}]):JSON.stringify({remoteClients:remote?1:0,...(seat.recentRemote?{lastRemoteActivityAt:Date.now()}:{})})}),
  hyprlandSession:()=>seat.session??false,readdirSync:()=>['1','2','self'],statSync:()=>({uid:1000}),
  readFileSync:(path:string)=>path==='/proc/2/comm'&&seat.locked?'hyprlock\n':'bash\n',
  fail:(message:string)=>{throw Error(message)},
  withNativeLock:(_:unknown,f:()=>unknown)=>f(),liveNativeBrowser:()=>running,
  existsSync:()=>false,threadHoldPath:()=>'/hold',resetNativeSessions:()=>{},stopNativeBrowser:()=>{},readNativeBrowser:()=>null,recordedProcessAlive:()=>false,
  launchNativeBrowser:(_:unknown,placement:string)=>{launched.push(placement);return {placement}},
  logNativeLifecycle:(_:unknown,event:string,__:unknown,detail:unknown)=>moves.push([event,detail]),
  addWindowRule:()=>{},checkNativeWindows:()=>1,withThreadLock:(_:unknown,f:()=>unknown)=>f(),retireThreadNativeBrowser:()=>{},
  applyNativeState:()=>{},join:(...parts:string[])=>parts.join('/'),writePrivate:()=>{},rmSync:()=>{},ensurePrivateDir:()=>{},
  leasePath:()=>'/lease',processStart:()=>1,process:{pid:1,getuid:()=>1000},otherLeases:()=>leased,
 };
 runInNewContext(functions+';withNativeBrowser({thread:"thr_fixture",dir:"/fixture",windowClass:"fixture"},true,b=>b)',context);
 return {launched,moves};
};
it.each([
 ['auto',false,{},'desktop'],['auto',true,{},'private'],['desktop',true,{},'desktop'],['private',false,{session:true},'private'],
 // An idle connected phone or web client does not hide someone who sits at the host.
 ['auto',true,{session:true},'desktop'],
 // Recent remote interaction chooses a private display even if the local monitor has not locked yet.
 ['auto',true,{session:true,recentRemote:true},'private'],
 ['auto',true,{session:true,locked:true},'private'],['auto',true,{session:true,dpms:false},'private'],
] as const)('native threads honor %s with remote presence %s and seat %j', (mode,remote,seat,expected)=>{
 expect(placementContext(mode,remote,seat).launched).toEqual([expected]);
});
it('keeps a running auto browser where it is when presence changes',()=>{
 const private_={placement:'private',display:{geometry:'1920x1080'}};
 expect(placementContext('auto',false,{session:true},private_,false)).toEqual({launched:[],moves:[]});
 expect(placementContext('auto',true,{},{placement:'desktop'},false)).toEqual({launched:[],moves:[]});
});
it('still moves a running browser for an explicit display setting',()=>{
 const result=placementContext('desktop',true,{},{placement:'private',display:{geometry:'1920x1080'}},false);
 expect(result).toEqual({launched:['desktop'],moves:[['placement-change',{from:'private',to:'desktop'}]]});
});
it('rejects invalid native display settings',()=>{
 expect(()=>runInNewContext(functions+';wantedPlacement()', {setting:()=> 'typo',fail:(s:string)=>{throw Error(s)}})).toThrow('BB_BROWSER_DISPLAY');
});
it('retires a closed desktop thread without requiring private-display geometry',()=>{
 const removed:string[]=[];
 const retire=source.slice(source.indexOf('function retireThreadNativeBrowser('),source.indexOf('// Under the profile',source.indexOf('function retireThreadNativeBrowser(')));
 runInNewContext(retire+';retireThreadNativeBrowser({thread:"thr_fixture",dir:"/fixture"})',{
  existsSync:()=>false,threadHoldPath:()=>'/hold',otherLeases:()=>false,readThreadRecord:()=>null,sessionList:()=>[],
  readNativeBrowser:()=>({placement:'desktop',pid:1}),liveNativeBrowser:()=>null,recordedProcessAlive:()=>false,
  profileHolder:()=>null,join:(...p:string[])=>p.join("/"),stopPrivateDisplay:()=>{},clearNativeRuntime:()=>{},recordPath:()=>'/browser.json',
  rmSync:(p:string)=>removed.push(p),logNativeLifecycle:()=>{},fail:(s:string)=>{throw Error(s)},
 });
 expect(removed).toEqual(["/fixture/display.json","/browser.json"]);
});
it('tells the handoff card where a paused window is',()=>{
 const pauseOp=source.slice(source.indexOf('  if (op === "pause") {'),source.indexOf('  if (op === "resume") {'));
 const pause=(backend:string,browser:unknown)=>{
  const printed:string[]=[],held:string[]=[];
  runInNewContext(`(function(){const op="pause";${pauseOp}})()`,{
   plannedIdentity:()=>({backend}),threadHoldPath:()=>'/hold',writePrivate:(path:string)=>held.push(path),nativeWorkspace:()=>'8',
   withNativeBrowser:(_:unknown,launch:boolean,f:(b:unknown)=>unknown)=>{expect(launch).toBe(false);return f(browser);},fail:(m:string)=>{throw Error(m)},
   withNativeLock:(_:unknown,f:()=>unknown)=>f(),withThreadLock:(_:unknown,f:()=>unknown)=>f(),threadCdp:()=>({}),
   console:{log:(line:string)=>printed.push(line)},JSON,
  });
  expect(held).toEqual(['/hold']);
  return JSON.parse(printed[0]!);
 };
 expect(pause('native',{placement:'desktop'})).toEqual({ok:true,workspace:'8',placement:'desktop'});
 expect(pause('native',{placement:'private'})).toEqual({ok:true,workspace:'8',placement:'private'});
 // An old record has no placement. Those browsers always ran on the desktop.
 expect(pause('native',{})).toEqual({ok:true,workspace:'8',placement:'desktop'});
 // A handoff with no live browser would show a dead viewer.
 expect(()=>pause('native',null)).toThrow('no open browser');
 expect(pause('agent',null)).toEqual({ok:true,workspace:'8'});
});
it('waits for an exiting browser before giving up on a close',()=>{
 const retire=source.slice(source.indexOf('function retireThreadNativeBrowser('),source.indexOf('// Under the profile',source.indexOf('function retireThreadNativeBrowser(')));
 const run=(exits:boolean)=>{
  const events:string[]=[];let checks=0;
  runInNewContext(retire+';retireThreadNativeBrowser({thread:"thr_fixture",dir:"/fixture"})',{
   existsSync:()=>false,threadHoldPath:()=>'/hold',otherLeases:()=>false,readThreadRecord:()=>null,sessionList:()=>[],
   readNativeBrowser:()=>({placement:'desktop',pid:7}),liveNativeBrowser:()=>null,recordedProcessAlive:()=>!exits||checks++<1,
   waitFor:(f:()=>unknown)=>f()||f(),profileHolder:()=>null,join:(...p:string[])=>p.join("/"),stopPrivateDisplay:()=>{},clearNativeRuntime:()=>{},recordPath:()=>'/browser.json',
   rmSync:()=>{},logNativeLifecycle:(_:unknown,e:string)=>events.push(e),fail:(s:string)=>{throw Error(s)},
  });
  return events;
 };
 expect(run(true)).toEqual(['retired']);
 expect(()=>run(false)).toThrow('Cannot verify');
});
it('logs and reports a thread browser that vanished on its own',()=>{
 const events:string[]=[],notices:string[]=[];
 runInNewContext(functions+';withNativeBrowser({thread:"thr_fixture",dir:"/fixture",windowClass:"fixture"},true,b=>b)',{
  setting:()=>'desktop',env:{},fail:(m:string)=>{throw Error(m)},withNativeLock:(_:unknown,f:()=>unknown)=>f(),liveNativeBrowser:()=>null,
  existsSync:()=>false,threadHoldPath:()=>'/hold',readNativeBrowser:()=>({pid:9}),recordedProcessAlive:()=>false,resetNativeSessions:()=>{},stopNativeBrowser:()=>{},
  launchNativeBrowser:()=>({placement:'desktop'}),logNativeLifecycle:(_:unknown,e:string)=>events.push(e),
  process:{pid:1,stderr:{write:(s:string)=>notices.push(s)}},addWindowRule:()=>{},checkNativeWindows:()=>1,withThreadLock:(_:unknown,f:()=>unknown)=>f(),
  retireThreadNativeBrowser:()=>{},applyNativeState:()=>{},join:(...p:string[])=>p.join('/'),writePrivate:()=>{},rmSync:()=>{},ensurePrivateDir:()=>{},
  leasePath:()=>'/lease',processStart:()=>1,otherLeases:()=>true,
 });
 expect(events).toEqual(['vanished']);
 expect(notices[0]).toContain('previous browser was gone');
});
it('drops saved windows before every native launch',()=>{
 const launch=source.slice(source.indexOf('function launchNativeBrowser('),source.indexOf('// Brave Origin opens'));
 const removed:string[]=[];
 runInNewContext(launch+';launchNativeBrowser({profile:"/p"})',{
  mkdirSync:()=>{},chmodSync:()=>{},existsSync:()=>false,profileHolder:()=>null,skipOriginStartup:()=>{},join:(...p:string[])=>p.join('/'),
  rmSync:(p:string)=>removed.push(p),startNativeBrowser:()=>({pid:1}),alive:()=>false,terminate:()=>{},stopNativeBrowser:()=>{},fail:(m:string)=>{throw Error(m)},
 });
 expect(removed).toEqual(['/p/Default/Sessions']);
});
it('escapes bbworkloads.slice via systemd-run when launching browser/display daemons',()=>{
 const helper=source.slice(source.indexOf('function inWorkloadCgroup()'),source.indexOf('// Starts a private display:'));
 const run=(opts:{platform?:string;cgroup?:string;env?:Record<string,string>;bus?:boolean;systemdRun?:string|null})=>{
  const calls:Array<[string,string[]]>=[];
  runInNewContext(helper+';spawnOutsideWorkload("/opt/brave",["--flag"],{detached:true})',{
   process:{platform:opts.platform??'linux'},
   env:opts.env??{XDG_RUNTIME_DIR:'/run/user/1000'},
   join:(...p:string[])=>p.join('/'),
   readFileSync:()=>opts.cgroup??'0::/user.slice/user-1000.slice/user@1000.service/bbworkloads.slice/run-1.scope\n',
   existsSync:(p:string)=>opts.bus!==false&&p==='/run/user/1000/bus',
   which:(bin:string)=>bin==='systemd-run'?(opts.systemdRun===undefined?'/usr/bin/systemd-run':opts.systemdRun):null,
   spawn:(cmd:string,args:string[])=>{calls.push([cmd,args]);return {pid:1};},
  });
  return calls;
 };
 expect(run({})).toEqual([['/usr/bin/systemd-run',['--user','--scope','--quiet','--slice=app.slice','--','/opt/brave','--flag']]]);
 expect(run({env:{DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus'},bus:false})).toEqual([['/usr/bin/systemd-run',['--user','--scope','--quiet','--slice=app.slice','--','/opt/brave','--flag']]]);
 expect(run({env:{}})).toEqual([['/opt/brave',['--flag']]]);
 expect(run({cgroup:'0::/user.slice/user-1000.slice/user@1000.service/app.slice/app.scope\n'})).toEqual([['/opt/brave',['--flag']]]);
 expect(run({bus:false})).toEqual([['/opt/brave',['--flag']]]);
 expect(run({systemdRun:null})).toEqual([['/opt/brave',['--flag']]]);
 expect(run({platform:'darwin'})).toEqual([['/opt/brave',['--flag']]]);
});
it.each(['control','watch'])('refuses the entire shared display before focus or lookup (%s)',mode=>{
 const desktopOp=source.slice(source.indexOf('  if (op === "desktop") {'),source.indexOf('  if (![\'show\','));
 expect(()=>runInNewContext(`(function(){const op="desktop";${desktopOp}})()`,{
  args:mode==='watch'?['desktop','--watch']:['desktop'],plannedIdentity:()=>({backend:'native',thread:'thr_a',shared:true}),
  fail:(m:string)=>{throw Error(m)},
 })).toThrow('only supports the thread');
});
it('raises the calling thread window on private displays during thread desktop',()=>{
 const desktopOp=source.slice(source.indexOf('  if (op === "desktop") {'),source.indexOf('  if (![\'show\','));
 const cdpOps:string[]=[];
 const printed:string[]=[];
 runInNewContext(`(function(){const op="desktop",args=["desktop"];${desktopOp}})()`,{
  plannedIdentity:()=>({backend:'native',thread:'thr_a',binding:{kind:'temporary'}}),
  withNativeBrowser:(_:unknown,launch:boolean,f:(b:unknown)=>unknown)=>{expect(launch).toBe(false);return f({pid:10,placement:'private',display:{name:':99',authority:'/a',vncSocket:'/tmp/s',pid:11,start:1}});},
  privateDisplayLive:(b:any)=>b.display,desktopTarget:(_:unknown,d:{name:string})=>({display:d.name}),
  existsSync:()=>true,threadHoldPath:()=>'/hold',
  withThreadLock:(_:unknown,f:()=>unknown)=>f(),
  readThreadRecord:()=>({windowId:42,sessions:{s1:'t1'}}),
  threadCdp:(_:unknown,__:unknown,action:string)=>{cdpOps.push(action);return {};},
  processStart:()=>1,fail:(m:string)=>{throw Error(m)},console:{log:(s:string)=>printed.push(s)},JSON,
 });
 expect(cdpOps).toEqual(['focus']);
 expect(JSON.parse(printed[0]!).display).toBe(':99');
});
it('activates and brings the active thread tab to front only on private displays',()=>{
 const cdpBlock=source.slice(source.indexOf(" } else if (input.op === 'prepare' || input.op === 'focus') {"),source.indexOf(" } else if (input.op === 'close') {"));
 expect(cdpBlock).toContain("Target.activateTarget");
 expect(cdpBlock).toContain("Page.bringToFront");
 expect(cdpBlock).toContain("if(input.privateDisplay)");
});
