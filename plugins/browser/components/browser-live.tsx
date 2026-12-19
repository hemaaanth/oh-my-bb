import {useCallback,useEffect,useRef,useState,type Ref} from 'react';
import {experimental_Icon as Icon,experimental_useAppPanel,useRealtime,useRpc,type PluginMessageDirectiveProps} from '@get-bb/plugin-sdk/app';
import type {browserHandoffRpcContract, BrowserLiveState} from '../src/browser-handoff-contract';
import {useIsBrowserDocked} from './docked-view';
import {useViewerPopout,embeddedViewerUrl} from './viewer-controls';

const focusRing='focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** Fullscreen keeps this iframe and its current viewer lease mounted. */
export function BrowserFrame({url,frameRef,fill=false}:{url:string;frameRef?:Ref<HTMLIFrameElement>;fill?:boolean}){
  let valid=false;
  try{const parsed=new URL(url,location.href);valid=parsed.protocol==='https:'||parsed.origin===location.origin;}catch{}
  if(!valid)return null;
  return <><style>{'.bb-browser-frame:fullscreen{width:100%;height:100%;aspect-ratio:auto!important}'}</style><iframe ref={frameRef} title="Browser session" src={embeddedViewerUrl(url)} allow="fullscreen; clipboard-read; clipboard-write" allowFullScreen referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin" className="bb-browser-frame block w-full border-0 bg-black" style={fill?{height:'100%',minHeight:0}:{aspectRatio:'16 / 9'}}/></>;
}
export function ViewerStallNotice({onOpen,onRetry}:{onOpen:()=>void;onRetry:()=>void}){
  return <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs">
    <span role="status" className="text-muted-foreground">Viewer didn’t load. Open in a browser tab (finish BB Connect sign-in if asked) or retry.</span>
    <span className="flex shrink-0 items-center gap-1.5">
      <button type="button" onClick={onOpen} className={`rounded-md bg-foreground px-2 py-1 font-medium text-background hover:opacity-90 ${focusRing}`}>Open in browser</button>
      <button type="button" onClick={onRetry} className={`rounded-md border border-border px-2 py-1 font-medium text-foreground hover:bg-state-hover ${focusRing}`}>Retry</button>
    </span>
  </div>;
}
/** A 24px icon button. The label is both the accessible name and the tooltip. */
function IconButton({label,icon,onClick,disabled}:{label:string;icon:string;onClick:()=>void;disabled?:boolean}){
  return <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className={`inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50 ${focusRing}`}>
    <Icon name={icon} aria-hidden className="size-3.5"/>
  </button>;
}

export function BrowserLive({message}:PluginMessageDirectiveProps){
  const threadId=message.threadId,rpc=useRpc<typeof browserHandoffRpcContract>();
  const panel=experimental_useAppPanel();
  const docked=useIsBrowserDocked(threadId);
  const [view,setView]=useState<BrowserLiveState|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null);
  // Closing an idle thread's view also closes its browser, so there is nothing left to reopen.
  const [closedHere,setClosedHere]=useState(false);
  const [attempt,setAttempt]=useState(0);
  const frame=useRef<HTMLIFrameElement>(null);
  const refresh=useCallback(()=>{void rpc.call('getBrowserView',{threadId}).then(setView).catch(()=>setError('Couldn’t load the live view.'));},[rpc,threadId]);
  useEffect(refresh,[refresh]);useRealtime('browser-view:'+threadId,refresh);
  const change=async(open:boolean)=>{
    setBusy(true);setError(null);
    try{if(open)setView(await rpc.call('openBrowserView',{threadId}));else{await rpc.call('closeBrowserView',{threadId});setView({kind:'closed'});setClosedHere(true);}}
    catch{setError(open?'The browser isn’t running. Ask the agent to open it again.':'Couldn’t close the view.');}finally{setBusy(false);}
  };
  const openSideTab=()=>{
    panel.openTab({
      tab:{id:'live-browser',context:{kind:'thread'},availability:'action'},
      title:'Live browser',
    });
  };
  const watching=view?.kind==='watch'&&view.url?view.url:null;
  const popout=useViewerPopout(frame,watching&&!docked?watching:null,attempt);
  const status=error?<span role="alert" className="min-w-0 truncate text-destructive" title={error}>{error}</span>
    :view===null?<span className="text-muted-foreground">Loading…</span>
    :watching?(docked?<span className="text-muted-foreground">Docked in side panel</span>:<span className="text-muted-foreground">View only</span>)
    :view.kind==='local'?<span className="min-w-0 text-muted-foreground">Live view works on sandbox hosts. On this computer, a browser handoff gives page controls.</span>
    :view.kind==='handoff'?<span className="min-w-0 truncate text-muted-foreground">Use the browser handoff in this chat.</span>
    :busy?<span className="text-muted-foreground">Opening…</span>:<span className="text-muted-foreground">Closed</span>;
  const actions=watching?(docked?<>
    <IconButton label="Focus side panel" icon="PanelRight" onClick={openSideTab}/>
    <IconButton label="Close view" icon="X" disabled={busy} onClick={()=>void change(false)}/>
  </>:<>
    <IconButton label="Dock in side panel" icon="PanelRight" onClick={openSideTab}/>
    <IconButton label="Fullscreen" icon="Maximize2" onClick={()=>void frame.current?.requestFullscreen?.().catch(()=>{})}/>
    <IconButton label="Open in new tab" icon="ExternalLink" disabled={!popout.canOpen} onClick={()=>{try{popout.open();}catch(cause){setError(cause instanceof Error?cause.message:'Couldn’t open the session.');}}}/>
    <IconButton label="Close view" icon="X" disabled={busy} onClick={()=>void change(false)}/>
  </>):view?.kind==='closed'&&!closedHere?<IconButton label="Show live browser" icon="Eye" disabled={busy} onClick={()=>void change(true)}/>:null;
  return <div className="my-2 overflow-hidden rounded-lg border border-border bg-background text-sm">
    <div className={`flex h-8 items-center gap-1.5 pl-3 pr-1 text-xs ${watching&&!docked?'border-b border-border':''}`}>
      <Icon name="Globe" aria-hidden className="size-3.5 shrink-0 text-muted-foreground"/>
      <span className="shrink-0 font-medium text-foreground">Live browser</span>
      <span className="flex min-w-0 flex-1 items-center">{status}</span>
      <span className="ml-1 flex shrink-0 items-center gap-0.5">{actions}</span>
    </div>
    {watching&&!docked&&popout.stalled?<ViewerStallNotice onOpen={()=>{try{popout.openInBrowser();}catch(cause){setError(cause instanceof Error?cause.message:'Couldn’t open the session.');}}} onRetry={()=>{setError(null);setAttempt(n=>n+1);}}/>:null}
    {watching&&!docked?<BrowserFrame key={attempt} url={watching} frameRef={frame}/>:null}
  </div>;
}
