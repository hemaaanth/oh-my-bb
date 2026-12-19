// @vitest-environment jsdom
import {act,cleanup,fireEvent,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {loadPluginApp,renderSlot} from '@get-bb/plugin-sdk/testing/app';
const app=await loadPluginApp(()=>import('../app'));afterEach(()=>{cleanup();vi.restoreAllMocks();vi.useRealTimers();});
function announce(frame:HTMLIFrameElement,data:Record<string,unknown>,origin=new URL(frame.src).origin,source:Window|null=frame.contentWindow){
 act(()=>{window.dispatchEvent(new MessageEvent('message',{origin,source,data:{protocol:'bb-desktop-v1',...data}}));});
}
it('resolves the owning message thread and never opens a historical view automatically',async()=>{
 const getBrowserView=vi.fn(async()=>({kind:'closed'})),openBrowserView=vi.fn(async()=>({kind:'watch',url:'https://sandbox--1234.getbb.app/#grant'})),closeBrowserView=vi.fn(async()=>null);
 const slot=renderSlot(app.messageDirectives.find(v=>v.id==='browser-live')!,{attributes:{threadId:'thr_other',url:'https://evil.example'},message:{threadId:'thr_browser'},source:'::browser-live{}',openWorkspaceFile:null} as never,{rpc:{getBrowserView,openBrowserView,closeBrowserView} as never});
 await waitFor(()=>expect(getBrowserView).toHaveBeenCalledWith({threadId:'thr_browser'}));expect(openBrowserView).not.toHaveBeenCalled();
 fireEvent.click(slot.getByRole('button',{name:'Show live browser'}));await waitFor(()=>expect(slot.getByTitle('Browser session')).toBeTruthy());expect(openBrowserView).toHaveBeenCalledWith({threadId:'thr_browser'});
 fireEvent.click(slot.getByRole('button',{name:'Close view'}));await waitFor(()=>expect(slot.queryByTitle('Browser session')).toBeNull());expect(closeBrowserView).toHaveBeenCalledWith({threadId:'thr_browser'});
 // Closing an idle thread's view closes its browser too, so no dead reopen button is left behind.
 expect(slot.getByText('Closed')).toBeTruthy();expect(slot.queryByRole('button',{name:'Show live browser'})).toBeNull();
});
it('explains a failed reopen in words the user can act on',async()=>{
 const slot=renderSlot(app.messageDirectives.find(v=>v.id==='browser-live')!,{attributes:{},message:{threadId:'thr_gone'},source:'::browser-live{}',openWorkspaceFile:null} as never,{rpc:{getBrowserView:async()=>({kind:'closed'}),openBrowserView:async()=>{throw Error('Open a headed sandbox browser with bb-browser first');}} as never});
 fireEvent.click(await slot.findByRole('button',{name:'Show live browser'}));
 await waitFor(()=>expect(slot.getByRole('alert').textContent).toMatch(/Ask the agent to open it again/));
});
it('keeps the same frame and grant on fullscreen',async()=>{
 const getBrowserView=vi.fn(async()=>({kind:'watch',url:'https://sandbox--1234.getbb.app/#grant'}));
 const slot=renderSlot(app.messageDirectives.find(v=>v.id==='browser-live')!,{attributes:{},message:{threadId:'thr_browser'},source:'::browser-live{}',openWorkspaceFile:null} as never,{rpc:{getBrowserView} as never});
 const frame=await slot.findByTitle('Browser session'),fullscreen=vi.fn(async()=>{});
 Object.defineProperty(frame,'requestFullscreen',{value:fullscreen});
 for(let i=0;i<3;i++)fireEvent.click(slot.getByRole('button',{name:'Fullscreen'}));
 expect(fullscreen).toHaveBeenCalledTimes(3);expect(slot.getByTitle('Browser session')).toBe(frame);expect(getBrowserView).toHaveBeenCalledOnce();
});
it('opens a prepared session synchronously through the desktop SDK without a WindowProxy, retaining the inline owner',async()=>{
 let inClick=false;
 const nativeOpen=vi.spyOn(window,'open').mockReturnValue(null);
 const openUrl=vi.fn((url:string)=>{expect(inClick).toBe(true);window.open(url,'_blank');return true;});
 const slot=renderSlot(app.messageDirectives.find(v=>v.id==='browser-live')!,{attributes:{},message:{threadId:'thr_browser'},source:'::browser-live{}',openWorkspaceFile:null} as never,{rpc:{getBrowserView:async()=>({kind:'watch',url:'https://viewer.example/#grant'})} as never,openUrl});
 const frame=await slot.findByTitle('Browser session') as HTMLIFrameElement,button=slot.getByRole('button',{name:'Open in new tab'});
 expect(button).toHaveProperty('disabled',true);
 const url='https://viewer.example/#grant&ticket=one-use';
 announce(frame,{state:'ready',url,expires:Date.now()+60000});
 inClick=true;fireEvent.click(button);fireEvent.click(button);inClick=false;
 expect(openUrl.mock.calls).toEqual([[url],[url]]);expect(nativeOpen).toHaveBeenCalledWith(url,'_blank');
 expect(slot.getByTitle('Browser session')).toBe(frame);expect(slot.queryByRole('alert')).toBeNull();
 announce(frame,{state:'elsewhere'});expect(button).toHaveProperty('disabled',true);
});
it('rejects untrusted readiness and a failed SDK launch leaves inline viewing intact',async()=>{
 const openUrl=vi.fn(()=>false);
 const slot=renderSlot(app.messageDirectives.find(v=>v.id==='browser-live')!,{attributes:{},message:{threadId:'thr_browser'},source:'::browser-live{}',openWorkspaceFile:null} as never,{rpc:{getBrowserView:async()=>({kind:'watch',url:'https://viewer.example/#grant'})} as never,openUrl});
 const frame=await slot.findByTitle('Browser session') as HTMLIFrameElement,button=slot.getByRole('button',{name:'Open in new tab'});
 const ready={state:'ready',url:'https://viewer.example/#grant&ticket=one-use',expires:Date.now()+60000};
 announce(frame,ready,'https://evil.example');announce(frame,ready,undefined,window);
 announce(frame,{...ready,url:'https://evil.example/#grant&ticket=one-use'});
 announce(frame,{...ready,url:'https://viewer.example/#old-grant&ticket=one-use'});
 announce(frame,{...ready,expires:Date.now()-1});
 expect(button).toHaveProperty('disabled',true);fireEvent.click(button);expect(openUrl).not.toHaveBeenCalled();
 announce(frame,ready);fireEvent.click(button);await slot.findByRole('alert');
 expect(slot.getByTitle('Browser session')).toBe(frame);expect(button).toHaveProperty('disabled',false);
});
it('clears a prepared URL on expiry and session replacement, including old-document messages on the reused iframe',async()=>{
 vi.useFakeTimers();
 let url='https://viewer.example/#grant';
 const slot=renderSlot(app.messageDirectives.find(v=>v.id==='browser-live')!,{attributes:{},message:{threadId:'thr_browser'},source:'::browser-live{}',openWorkspaceFile:null} as never,{rpc:{getBrowserView:async()=>({kind:'watch',url})} as never,openUrl:()=>true});
 await act(async()=>{});
 const frame=slot.getByTitle('Browser session') as HTMLIFrameElement,button=slot.getByRole('button',{name:'Open in new tab'});
 const ready={state:'ready',url:url+'&ticket=one-use',expires:Date.now()+100};
 announce(frame,ready);expect(button).toHaveProperty('disabled',false);
 await act(async()=>{await vi.advanceTimersByTimeAsync(100);});expect(button).toHaveProperty('disabled',true);
 announce(frame,{...ready,expires:Date.now()+60000});expect(button).toHaveProperty('disabled',false);
 url='https://viewer.example/#new-grant';await slot.emitRealtime('browser-view:thr_browser',null);
 expect(button).toHaveProperty('disabled',true);
 announce(frame,{...ready,expires:Date.now()+60000});expect(button).toHaveProperty('disabled',true);
 announce(frame,{state:'ready',url:url+'&ticket=new-ticket',expires:Date.now()+60000});expect(button).toHaveProperty('disabled',false);
});

it('switches a browser handoff card to refresh when the 15m link expires and restores the session on click',async()=>{
 vi.useFakeTimers();
 vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
 const refreshBrowserHandoff=vi.fn(async()=>({viewerUrl:'https://local--4567.getbb.app/#grant-2',viewerExpiresAt:Date.now()+15*60_000,inlineViewer:false}));
 const slot=renderSlot(
  app.pendingInteractions.find(v=>v.id==='browser-handoff')!,
  {
   interaction:{
    id:'pint_1',
    threadId:'thr_browser',
    title:'Browser needs your attention',
    createdAt:Date.now(),
    expiresAt:Date.now()+24*60*60_000,
    payload:{
     instructions:'Sign in to ClickHouse Cloud.',
     host:'My desktop',
     inlineViewer:false,
     viewerUrl:'https://local--4567.getbb.app/#grant-1',
     viewerExpiresAt:Date.now()+1000,
     viewerNotice:'Open the browser session in a new tab to act in the browser, then select Done here.',
    },
   },
   submit:vi.fn(async()=>{}),
   cancel:vi.fn(async()=>{}),
  } as never,
  {rpc:{refreshBrowserHandoff} as never},
 );
 expect((slot.getByRole('link',{name:'Open session'}) as HTMLAnchorElement).href).toBe('https://local--4567.getbb.app/#grant-1');
 await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
 expect(slot.queryByRole('link',{name:'Open session'})).toBeNull();
 expect(slot.getByText(/Session link expired/)).toBeTruthy();
 await act(async()=>{fireEvent.click(slot.getByRole('button',{name:'Refresh link'}));});
 expect(refreshBrowserHandoff).toHaveBeenCalledWith({threadId:'thr_browser'});
 expect((slot.getByRole('link',{name:'Open session'}) as HTMLAnchorElement).href).toBe('https://local--4567.getbb.app/#grant-2');
});

it('docks the live browser into the thread side tab without duplicating the viewer iframe',async()=>{
 const liveUrl='https://sandbox--1234.getbb.app/#grant';
 const openTab=vi.fn(()=>true);
 const inlineSlot=renderSlot(
  app.messageDirectives.find(v=>v.id==='browser-live')!,
  {attributes:{},message:{threadId:'thr_dock'},source:'::browser-live{}',openWorkspaceFile:null} as never,
  {rpc:{getBrowserView:async()=>({kind:'watch',url:liveUrl})} as never,experimental_panel:{openTab}},
 );
 expect(await inlineSlot.findByTitle('Browser session')).toBeTruthy();
 fireEvent.click(inlineSlot.getByRole('button',{name:'Dock in side panel'}));
 expect(openTab).toHaveBeenCalledWith({
  tab:{id:'live-browser',context:{kind:'thread'},availability:'action'},
  title:'Live browser',
 });

 const liveTab=app.tabs.find(t=>t.id==='live-browser')!;
 const openBrowserView=vi.fn(async()=>({kind:'watch',url:liveUrl}));
 const tabSlot=renderSlot(
  liveTab as never,
  {threadId:'thr_dock',projectId:'proj_1',environment:null,params:null} as never,
  {rpc:{getBrowserView:async()=>({kind:'watch',url:liveUrl}),openBrowserView} as never},
 );
 const tabFrame=await tabSlot.findByTitle('Browser session') as HTMLIFrameElement;
 expect(tabFrame.style.height).toBe('100%');
 expect(inlineSlot.container.querySelector('iframe')).toBeNull();
 expect(document.querySelectorAll('iframe')).toHaveLength(1);
 expect(inlineSlot.getByText('Docked in side panel')).toBeTruthy();

 tabSlot.unmount();
 await waitFor(()=>expect(inlineSlot.container.querySelector('iframe')).not.toBeNull());
 expect(inlineSlot.queryByText('Docked in side panel')).toBeNull();
});

it('reopens a closed browser session from the Live browser side tab',async()=>{
 const liveTab=app.tabs.find(t=>t.id==='live-browser')!;
 const openBrowserView=vi.fn(async()=>({kind:'watch',url:'https://sandbox--1234.getbb.app/#grant'}));
 const tabSlot=renderSlot(
  liveTab as never,
  {threadId:'thr_reopen',projectId:'proj_1',environment:null,params:null} as never,
  {rpc:{getBrowserView:async()=>({kind:'closed'}),openBrowserView} as never},
 );
 const showButtons=await tabSlot.findAllByRole('button',{name:'Show live browser'});
 fireEvent.click(showButtons[0]!);
 await waitFor(()=>expect(openBrowserView).toHaveBeenCalledWith({threadId:'thr_reopen'}));
 expect(await tabSlot.findByTitle('Browser session')).toBeTruthy();
});

it('offers Open in browser and Retry when the live viewer iframe stalls without bb-desktop-v1 messages',async()=>{
 vi.useFakeTimers();
 const url='https://sandbox--1234.getbb.app/#grant',openUrl=vi.fn(()=>true);
 const slot=renderSlot(
  app.messageDirectives.find(v=>v.id==='browser-live')!,
  {attributes:{},message:{threadId:'thr_stalled'},source:'::browser-live{}',openWorkspaceFile:null} as never,
  {rpc:{getBrowserView:async()=>({kind:'watch',url})} as never,openUrl},
 );
 await act(async()=>{});
 const frame=slot.getByTitle('Browser session') as HTMLIFrameElement;
 const button=slot.getByRole('button',{name:'Open in new tab'}) as HTMLButtonElement;
 expect(button.disabled).toBe(true);
 act(()=>{vi.advanceTimersByTime(6000);});
 expect(button.disabled).toBe(false);
 fireEvent.click(slot.getByRole('button',{name:'Open in browser'}));
 expect(openUrl).toHaveBeenCalledExactlyOnceWith(url);
 fireEvent.click(button);
 expect(openUrl).toHaveBeenCalledTimes(2);
 fireEvent.click(slot.getByRole('button',{name:'Retry'}));
 expect(slot.queryByRole('button',{name:'Open in browser'})).toBeNull();
 const retried=slot.getByTitle('Browser session') as HTMLIFrameElement;
 expect(retried).not.toBe(frame);
 act(()=>{vi.advanceTimersByTime(6000);});
 expect(slot.getByRole('button',{name:'Open in browser'})).toBeTruthy();
 announce(retried,{state:'viewing'});
 expect(slot.queryByRole('button',{name:'Open in browser'})).toBeNull();
});
