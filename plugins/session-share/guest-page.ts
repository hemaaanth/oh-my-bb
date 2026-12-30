import { createHash } from "node:crypto";

// Inline blocks are static. The CSP allows them by hash, so the page does not
// need 'unsafe-inline'. Keep every interpolation out of these constants.
const MINIMAL_STYLE = String.raw`
:root{color-scheme:light;--canvas:#f9fafb;--ink:#262626;--muted:#737373}@media(prefers-color-scheme:dark){:root{color-scheme:dark;--canvas:#101010;--ink:#dfdfde;--muted:#9b9b9b}}*{box-sizing:border-box}body{min-height:100vh;margin:0;padding:max(24px,env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(20px,env(safe-area-inset-left));background:var(--canvas);color:var(--ink);font:15px/1.6875 Inter,"Inter Variable",ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif;letter-spacing:-.0109598em;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;font-feature-settings:"kern","liga","cv05","cv10"}main{width:min(728px,100%);margin:20vh auto 0}h1{margin:0;font-size:17px;line-height:1.4;font-weight:500}p{max-width:520px;margin:6px 0 0;color:var(--muted)}
`;

// Colours and type follow hem.so: gray-50 and zinc-950 pages, neutral ink,
// muted neutral-500 and #9b9b9b, hairline neutral-500/10 rules, the green
// selection, and its system font stack. Layout follows BB's own thread view.
const GUEST_STYLE = String.raw`
:root{color-scheme:light;--canvas:#f9fafb;--surface:#fff;--raised:#f3f4f6;--line:rgb(115 115 115/.14);--line-strong:rgb(115 115 115/.3);--ink:#262626;--muted:#737373;--faint:#a3a3a3;--subtle:#737373;--code:#f3f4f6;--deco:#d4d4d4;--deco-hover:#a3a3a3;--accent:#2f6b45;--select:#2f6b45;--danger:#b42318;--shadow:0 0 0 1px rgba(25,37,50,.05),0 3px 7px -3px rgba(25,37,50,.1),0 6px 12px -2px rgba(25,37,50,.1);--float-shadow:0 1px 2px rgba(25,37,50,.06),0 4px 10px -4px rgba(25,37,50,.14);--ease:cubic-bezier(.215,.61,.355,1);--mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--canvas:#101010;--surface:#1c1c1c;--raised:#1c1c1c;--line:#262626;--line-strong:#333;--ink:#dfdfde;--muted:#9b9b9b;--faint:#6b6b6b;--subtle:#9b9b9b;--code:#1c1c1c;--deco:#404040;--deco-hover:#525252;--accent:#6fbf8a;--select:#1f4a2f;--danger:#f08a7e;--shadow:0 16px 70px rgb(0 0 0/20%);--float-shadow:0 2px 8px rgb(0 0 0/35%)}.message.user .body :not(pre)>code{background:var(--canvas)}.topbar .pane-switch button[aria-pressed=true]{background:var(--line-strong)}.t0{--tone:#60a5fa}.t1{--tone:#a78bfa}.t2{--tone:#2dd4bf}.t3{--tone:#fbbf24}.t4{--tone:#fb7185}.t5{--tone:#38bdf8}}
*{box-sizing:border-box}html{min-height:100%}body{min-height:100vh;margin:0;background:var(--canvas);color:var(--ink);font:15px/1.6875 Inter,"Inter Variable",ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif;letter-spacing:-.0109598em;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;font-feature-settings:"kern","liga","cv05","cv10"}::selection{background:var(--select);color:#fff}button,input,textarea{font:inherit;letter-spacing:inherit}.hidden{display:none!important}.boot{position:fixed;inset:0;z-index:80;display:grid;place-items:center;background:var(--canvas);color:var(--muted);font-size:13px}body:not(.booting)>.boot{display:none}
.login,.unavailable{position:fixed;inset:0;z-index:20;padding:max(24px,env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(20px,env(safe-area-inset-left));background:var(--canvas)}.unavailable{z-index:30}.login-inner,.unavailable-inner{width:min(728px,100%);margin:20vh auto 0}.login h1,.unavailable h1{margin:0;font-size:17px;line-height:1.4;font-weight:500}.login p,.unavailable p{max-width:520px;margin:6px 0 24px;color:var(--muted)}.unavailable p{margin-bottom:0}.primary{width:min(360px,100%);display:flex;align-items:center;justify-content:center;min-height:40px;border:0;border-radius:10px;background:var(--ink);color:var(--canvas);font-size:14px;font-weight:550;cursor:pointer;transition:opacity 150ms var(--ease),scale 150ms var(--ease)}.primary:hover{opacity:.88}.primary:active{scale:.98}.primary:disabled{cursor:wait;opacity:.5}
.shell{display:flex;flex-direction:column;height:100vh;height:100dvh}.topbar{display:flex;flex:none;align-items:center;justify-content:space-between;gap:16px;height:44px;padding:0 max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));border-bottom:1px solid var(--line);background:var(--canvas)}.session-title{display:flex;min-width:0;align-items:center}.session-title strong{overflow:hidden;font-size:14px;font-weight:500;text-overflow:ellipsis;white-space:nowrap}.meta{display:flex;flex:none;align-items:center;gap:6px;max-width:60%;color:var(--muted);font-size:12px;line-height:1;font-variant-numeric:tabular-nums slashed-zero;white-space:nowrap}.pill{display:inline-flex;min-width:0;align-items:center;gap:5px;height:24px;padding:0 9px 0 8px;border:1px solid var(--line);border-radius:999px;background:var(--surface);cursor:default}.pill svg{width:13px;height:13px;flex:none;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}.pill-label{min-width:0;overflow:hidden;text-overflow:ellipsis}.guest-pill{max-width:200px}.time-pill{flex:none}
.pane-switch{display:none}.panes{display:grid;flex:1;min-height:0;grid-template-columns:minmax(0,1fr)}.conversation-pane{display:flex;flex-direction:column;min-width:0;min-height:0}.conversation-body{position:relative;display:flex;flex:1;flex-direction:column;min-height:0}.scroller{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable both-edges}.pinpoint-stage{position:relative;min-width:0;min-height:0;background:var(--canvas)}.pinpoint-root{width:100%;height:100%}
@media(min-width:1024px){body.review .panes{grid-template-columns:minmax(360px,40%) minmax(0,1fr)}body.review .pinpoint-stage{border-left:1px solid var(--line)}}
@media(max-width:1023.98px){body.review .session-title{flex:1}body.review .pane-switch{display:inline-flex}body.review[data-pane=preview] .conversation-pane,body.review[data-pane=conversation] .pinpoint-stage{display:none}}
.pane-switch{flex:none;align-items:center;gap:2px;height:24px;padding:1px;border:1px solid var(--line);border-radius:999px;background:var(--surface)}.pane-switch button{display:inline-flex;align-items:center;height:20px;padding:0 9px;border:0;border-radius:999px;background:transparent;color:var(--muted);font-size:12px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color 150ms var(--ease),color 150ms var(--ease)}.pane-switch button:hover{color:var(--ink)}.pane-switch button[aria-pressed=true]{background:var(--line);color:var(--ink)}.pane-switch button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}.pane-switch .short{display:none}
.layout{width:min(760px,100%);margin:0 auto;padding:24px 16px 88px}.timeline{display:flex;flex-direction:column;min-width:0}.working{width:max-content;margin:4px 0 0;color:var(--muted);font-size:13px;line-height:20px;visibility:hidden}.working.on{visibility:visible;background:linear-gradient(90deg,var(--muted) 0 35%,var(--ink) 50%,var(--muted) 65% 100%) 0 0/250% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:working-shimmer 2.4s linear infinite}@keyframes working-shimmer{from{background-position:100% 0}to{background-position:0 0}}
.message{position:relative;min-width:0}.message .role{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.message .body{overflow-wrap:anywhere}.message.user{align-self:flex-end;max-width:min(85%,640px);margin:16px 0 12px;padding:9px 14px;border-radius:16px;background:var(--raised)}.message.user:first-child{margin-top:0}.message.assistant{margin:8px 0 12px}.message.assistant+.message.assistant{margin-top:4px}
.message .body>:first-child{margin-top:0}.message .body>:last-child{margin-bottom:0}.message .body p,.message .body ul,.message .body ol,.message .body pre,.message .body blockquote{margin:0 0 14px}.message .body p{line-height:1.625}.message .body h1,.message .body h2,.message .body h3,.message .body h4{margin:24px 0 8px;line-height:1.35;font-weight:500}.message .body h1{font-size:20px}.message .body h2{font-size:17px}.message .body h3,.message .body h4{font-size:15px}.message .body ul,.message .body ol{padding-left:1.35em}.message .body li+li{margin-top:2px}.message .body pre{overflow:auto;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--code);font-size:13px;line-height:1.55;white-space:pre}.message .body code{font-family:var(--mono);font-size:.875em}.message .body :not(pre)>code{padding:1px 5px;border-radius:6px;background:var(--raised)}.message.user .body :not(pre)>code{background:var(--surface)}.message .body a{color:inherit;text-decoration:underline;text-decoration-color:var(--deco);text-decoration-thickness:1.5px;text-underline-offset:2.5px;text-decoration-skip-ink:all;transition:text-decoration-color 150ms var(--ease)}.message .body a:hover{text-decoration-color:var(--deco-hover)}.message .body blockquote{padding-left:14px;border-left:2px solid var(--line-strong);color:var(--muted)}.message .body hr{height:1px;margin:20px 0;border:0;background:var(--line)}
bb-table-scroll{display:block;width:100%;margin:4px 0 16px;overflow-x:auto;border:1px solid var(--line);border-radius:12px;background:var(--surface)}bb-table-scroll:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.message .body table{width:100%;min-width:640px;border-collapse:separate;border-spacing:0;font-size:13px;line-height:1.55;overflow-wrap:break-word;word-break:normal}.message .body th,.message .body td{min-width:120px;max-width:420px;padding:9px 12px;border-right:1px solid var(--line);border-bottom:1px solid var(--line);text-align:left;vertical-align:top}.message .body th:last-child,.message .body td:last-child{border-right:0}.message .body tbody tr:last-child td{border-bottom:0}.message .body th{background:var(--raised);font-weight:600}
.not-shared{display:inline-flex;align-items:center;gap:6px;margin:2px 0 12px;padding:5px 10px;border:1px dashed var(--line-strong);border-radius:10px;color:var(--muted);font-size:12px;line-height:1.4}
.images{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}.images img{display:block;max-width:100%;max-height:260px;border:1px solid var(--line);border-radius:12px;background:var(--raised)}.message.user .images{justify-content:flex-end}.image-missing{padding:5px 10px;border:1px dashed var(--line-strong);border-radius:10px;color:var(--muted);font-size:12px}
.empty{padding:16vh 0;color:var(--muted);text-align:center}
.t0{--tone:#2563eb}.t1{--tone:#7c3aed}.t2{--tone:#0f766e}.t3{--tone:#b45309}.t4{--tone:#be123c}.t5{--tone:#0369a1}.message.guest{align-self:flex-start;max-width:min(85%,640px);margin:16px 0 12px}.message.guest:first-child{margin-top:0}.message.guest+.message.guest{margin-top:4px}.message.guest .name{margin:0 0 2px 14px;color:var(--tone);font-size:12px;line-height:16px;font-weight:500}.message.guest .body{padding:9px 14px;border-radius:16px;background:color-mix(in srgb,var(--tone) 10%,var(--surface));line-height:1.625;white-space:pre-wrap}
.composer{flex:none;width:min(760px,100%);margin:0 auto;padding:0 16px max(16px,env(safe-area-inset-bottom))}.composer-box{display:flex;align-items:flex-end;gap:8px;padding:8px 8px 8px 14px;border:1px solid var(--line);border-radius:16px;background:var(--surface);box-shadow:var(--float-shadow);transition:border-color 150ms var(--ease)}.composer-box:focus-within{border-color:var(--line-strong)}.composer textarea{flex:1;min-width:0;min-height:24px;max-height:200px;margin:4px 0;padding:0;border:0;outline:0;background:transparent;color:var(--ink);font-size:15px;line-height:24px;resize:none;overflow-y:auto;field-sizing:content}.composer textarea::placeholder{color:var(--faint)}.composer-send{display:grid;flex:none;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:999px;background:var(--ink);color:var(--canvas);cursor:pointer;transition:opacity 150ms var(--ease),scale 150ms var(--ease)}.composer-send:disabled{cursor:default;opacity:.3}.composer-send:not(:disabled):active{scale:.94}.composer-send:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.composer-send svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}.composer-error{margin:6px 14px 0;color:var(--danger);font-size:12px;line-height:16px}
.new-activity{position:absolute;bottom:max(16px,calc(env(safe-area-inset-bottom) + 8px));left:50%;z-index:5;translate:-50% 0;display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 11px 0 9px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--muted);box-shadow:var(--float-shadow);font-size:12px;font-weight:500;line-height:1;cursor:pointer;transition:background-color 150ms var(--ease),color 150ms var(--ease)}.new-activity:hover{background:var(--raised);color:var(--ink)}.new-activity:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.new-activity svg{width:13px;height:13px;flex:none;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.proxy-error{position:fixed;top:52px;left:50%;z-index:60;width:min(680px,calc(100% - 24px));translate:-50% 0;padding:10px 14px;border:1px solid color-mix(in srgb,var(--danger) 40%,var(--line));border-radius:12px;background:var(--surface);color:var(--danger);box-shadow:var(--shadow);font-size:13px;font-weight:500}
@media(max-width:640px){.topbar{gap:10px;padding:0 12px}.pane-switch .full{display:none}.pane-switch .short{display:inline}.guest-pill{max-width:120px}.layout{padding:16px 12px 72px}.message.user,.message.guest{max-width:92%}.composer{padding:0 12px max(12px,env(safe-area-inset-bottom))}.composer textarea{font-size:16px}}
@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}.working.on{animation:none;background:none;color:var(--muted)}.primary:active{scale:1}.composer-send:not(:disabled):active{scale:1}}
`;

const GUEST_SCRIPT = String.raw`
const $=(id)=>document.getElementById(id);
const bootStatus=$('boot-status'),login=$('login'),loginText=$('login-text'),guestName=$('guest-name'),guestPill=$('guest-pill'),joinButton=$('join'),unavailable=$('unavailable'),proxyError=$('proxy-error'),sharedSession=$('shared-session'),scroller=$('conversation'),timeline=$('timeline'),title=$('title'),expiry=$('expiry'),expiryPill=$('expiry-pill'),working=$('working'),pinpointStage=$('pinpoint-stage'),pinpointRoot=$('pinpoint-root'),newActivity=$('new-activity'),showConversation=$('show-conversation'),showPreview=$('show-preview'),composer=$('composer'),composerText=$('composer-text'),composerSend=$('composer-send'),composerError=$('composer-error');
let csrf='',lastKey='',hasLoaded=false,stopped=false,knownExpiresAt=0,inviteError='',joining=false,session=0,mountedPermissions='',reviewing=false,canMessage=false,sending=false,clientId='',clientText='',followNext=false;
// Live updates. While the stream is open, api/state is read every 30 s for
// the header only. When the stream fails, the page polls every 2 s again.
// A review share keeps the 2 s poll for Pinpoint.
let stream=null,streaming=false,lastEventId='',streamDelay=0,streamTimer=0,lastStateAt=0;
// The invite secret is in the fragment, so it never reaches a server log.
// Take it out of the address bar at once. Opening the page spends nothing:
// only a click on Join redeems it, so a link scanner cannot use it up.
const inviteMatch=location.hash.match(/(?:^#|&)invite=([A-Za-z0-9_-]+)/);
let invite=inviteMatch?inviteMatch[1]:'';
if(inviteMatch)history.replaceState(null,'',location.pathname+location.search);
const reducedMotion=window.matchMedia('(prefers-reduced-motion: reduce)');
function finishBoot(){document.body.classList.remove('booting')}
function showSignIn(signedInAs){dropStream(true);sharedSession.classList.add('hidden');loginText.textContent=invite?(inviteError||(signedInAs?'You are signed in as '+signedInAs+'. Join with this new link?':'You were invited to this shared session. This link works once.')):inviteError||'This share uses personal invite links. Ask the owner for a new link.';joinButton.classList.toggle('hidden',!invite);login.classList.remove('hidden');finishBoot()}
async function redeem(code){const response=await fetch('./api/redeem',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({invite:code})});if(response.ok)return true;if(response.status===404||response.status===410){showUnavailable();return false}const data=await response.json().catch(()=>({}));inviteError=data.error||'This invite link was already used or is not valid.';return false}
function showUnavailable(){stopped=true;dropStream(true);login.classList.add('hidden');sharedSession.classList.add('hidden');unavailable.classList.remove('hidden');document.title='Shared session unavailable';finishBoot()}
// On a narrow screen a review share shows one pane at a time.
function showPane(name){document.body.dataset.pane=name;showConversation.setAttribute('aria-pressed',String(name==='conversation'));showPreview.setAttribute('aria-pressed',String(name==='preview'))}
showConversation.addEventListener('click',()=>showPane('conversation'));
showPreview.addEventListener('click',()=>showPane('preview'));
function scrollPane(top,behavior){if(typeof scroller.scrollTo==='function')scroller.scrollTo({top,behavior});else scroller.scrollTop=top}
function atBottom(){return scroller.scrollTop+scroller.clientHeight>=scroller.scrollHeight-120}
function scrollToLatest(behavior=reducedMotion.matches?'auto':'smooth'){newActivity.classList.add('hidden');requestAnimationFrame(()=>scrollPane(scroller.scrollHeight,behavior))}
scroller.addEventListener('scroll',()=>{if(atBottom())newActivity.classList.add('hidden')},{passive:true});
newActivity.addEventListener('click',()=>scrollToLatest());
function firstVisibleMessage(){const top=scroller.getBoundingClientRect().top;for(const card of timeline.querySelectorAll('.message')){const rect=card.getBoundingClientRect();if(rect.bottom>top)return{id:card.id,top:rect.top}}return null}
function timeLeft(at){const minutes=Math.max(0,Math.ceil((at-Date.now())/60000));if(minutes<1)return'<1m';if(minutes<60)return minutes+'m';const hours=Math.floor(minutes/60);if(hours<24)return hours+'h'+(minutes%60?' '+minutes%60+'m':'');return Math.floor(hours/24)+'d'}
const ROLE_LABEL={user:'User',assistant:'Agent'};
// A guest message is plain text. Its name and tone come from the server.
function guestCard(message){const tone='t'+(Math.abs(Math.floor(Number(message.tone)||0))%6),name=String(message.name||'Guest'),text=String(message.text||''),id='message-'+message.id,key='guest|'+tone+'|'+name+'|'+text,old=document.getElementById(id);if(old&&old.dataset.key===key)return old;const card=document.createElement('article');card.className='message guest '+tone;card.id=id;card.dataset.key=key;const label=document.createElement('div');label.className='name';label.textContent=name;const body=document.createElement('div');body.className='body';body.textContent=text;card.append(label,body);return card}
// Images load through this share's session only. The server checks each one.
function imageStrip(message){const count=Math.min(8,Number(message.images)||0);if(!count)return null;const strip=document.createElement('div');strip.className='images';for(let index=0;index<count;index++){const img=document.createElement('img');img.alt='Image '+(index+1);img.loading='lazy';img.decoding='async';img.onerror=()=>{const missing=document.createElement('span');missing.className='image-missing';missing.textContent='Image unavailable';img.replaceWith(missing)};img.src='./api/image?m='+encodeURIComponent(message.id)+'&i='+index;strip.append(img)}return strip}
// A card that did not change is kept, so its images do not load again.
function messageCard(message,draft){if(!draft&&message.role==='guest')return guestCard(message);const role=draft?'assistant':message.role,id=(draft?'draft-':'message-')+message.id,key=role+'|'+(Number(message.images)||0)+'|'+message.html,old=document.getElementById(id);if(old&&old.dataset.key===key)return old;const card=document.createElement('article');card.className='message '+role;card.id=id;card.dataset.key=key;const label=document.createElement('div');label.className='role';label.textContent=ROLE_LABEL[role]||role;const body=document.createElement('div');body.className='body';body.innerHTML=message.html;card.append(label,body);const strip=draft?null:imageStrip(message);if(strip)card.append(strip);return card}
function renderMessages(messages,drafts=[]){const initial=!hasLoaded,follow=initial||followNext||atBottom(),anchor=follow?null:firstVisibleMessage();if(!messages.length&&!drafts.length){const empty=document.createElement('div');empty.className='empty';empty.textContent='This session has no messages yet.';timeline.replaceChildren(empty)}else timeline.replaceChildren(...messages.map((message)=>messageCard(message,false)),...drafts.map((draft)=>messageCard(draft,true)));hasLoaded=true;followNext=false;requestAnimationFrame(()=>{if(follow){scrollPane(scroller.scrollHeight,initial||reducedMotion.matches?'auto':'smooth');newActivity.classList.add('hidden');return}if(anchor){const restored=document.getElementById(anchor.id);if(restored)scroller.scrollTop+=restored.getBoundingClientRect().top-anchor.top}newActivity.classList.remove('hidden')})}
// A draft is an agent message still being written. The next snapshot
// replaces it with the final text.
function renderDraft(draft){const follow=atBottom();let card=document.getElementById('draft-'+draft.id);if(card){card.querySelector('.body').innerHTML=draft.html;card.dataset.key=''}else{const empty=timeline.querySelector('.empty');if(empty)empty.remove();timeline.append(messageCard(draft,true))}if(follow)scrollToLatest('auto');else newActivity.classList.remove('hidden')}
// Guest messages do not move maxSeq, so the key also counts them.
function stateKey(data){const guests=(data.messages||[]).filter((message)=>message.role==='guest');return data.maxSeq+'|'+guests.length+'|'+(guests.length?guests[guests.length-1].id:'')}
function startStream(){streamTimer=0;if(stopped||stream||!window.EventSource)return;const source=new EventSource('./api/stream'+(lastEventId?'?after='+encodeURIComponent(lastEventId):''));stream=source;
  source.onopen=()=>{if(stream===source)streaming=true};
  // Only a good event proves the stream works. Then the backoff starts over.
  source.addEventListener('snapshot',(event)=>{if(stream!==source)return;lastEventId=event.lastEventId;const data=JSON.parse(event.data);streamDelay=0;working.classList.toggle('on',data.status==='active');lastKey=stateKey(data);renderMessages(data.messages,data.drafts)});
  source.addEventListener('draft',(event)=>{if(stream!==source)return;lastEventId=event.lastEventId;renderDraft(JSON.parse(event.data));streamDelay=0});
  // Access ended. api/state tells the page what to show.
  source.addEventListener('ended',()=>{if(stream!==source)return;dropStream(true);loadState().catch(()=>{})});
  source.onerror=()=>{if(stream===source)dropStream(false)}}
function dropStream(ended){if(stream){stream.close();stream=null}streaming=false;lastKey='';if(ended&&streamTimer){clearTimeout(streamTimer);streamTimer=0}if(ended||stopped||streamTimer)return;streamDelay=Math.min(30000,streamDelay?streamDelay*2:2000);streamTimer=setTimeout(startStream,streamDelay)}
// The top bar: two quiet pills on the right, the guest's name and the time left.
function renderMeta(data){const name=data.guest?String(data.guest.name):'';guestName.textContent=name;guestPill.title=name?'You are viewing as '+name:'';guestPill.classList.toggle('hidden',!name);expiry.textContent=knownExpiresAt>0?timeLeft(knownExpiresAt)+' left':'No end time';expiryPill.title=knownExpiresAt>0?'Ends '+new Date(knownExpiresAt).toLocaleString([],{dateStyle:'medium',timeStyle:'short'}):String(data.expiresIn||'')}
async function loadState(){
  // A response that started before Join belongs to the old guest. Drop it.
  const started=session,stale=()=>joining||started!==session;
  const response=await fetch('./api/state',{cache:'no-store'});
  if(stale())return;
  if(response.status===404||response.status===410){showUnavailable();return}
  if(response.status===401){showSignIn();return}
  if(!response.ok)throw new Error('Unable to load the shared session.');
  const data=await response.json();
  if(stale())return;
  // A new invite wins over an old session in this browser, but only on Join.
  if(invite){showSignIn(data.guest?data.guest.name:'Guest');return}
  knownExpiresAt=Number(data.share.expiresAt)||0;
  login.classList.add('hidden');inviteError='';
  csrf=data.csrfToken;
  proxyError.textContent=data.proxyError||'';
  proxyError.classList.toggle('hidden',!data.proxyError);
  sharedSession.classList.remove('hidden');
  title.textContent=data.share.title;document.title=data.share.title||'Shared session';
  renderMeta(data);
  working.classList.toggle('on',data.thread.status==='active');
  reviewing=Boolean(data.share.mode==='review'&&data.share.previewUrl);
  document.body.classList.toggle('review',reviewing);
  pinpointStage.classList.toggle('hidden',!reviewing);
  // Polling drew the timeline without drafts, so the stream must resend everything.
  // A stream that is still connecting already sent its old id. Open a new one.
  canMessage=Boolean(data.guest&&data.guest.canMessage);setComposer();
  const key=stateKey(data);
  if(!streaming&&key!==lastKey){lastKey=key;lastEventId='';if(stream){stream.close();stream=null}renderMessages(data.messages)}
  if(reviewing){
    const target=String(data.navigation&&data.navigation.url||data.share.previewUrl);
    const proxyBase='./sandbox/'+encodeURIComponent(String(data.proxyToken))+'/proxy';
    if(!window.PinpointPublicReview)throw new Error('Pinpoint review controller did not load.');
    // Pinpoint takes permissions only on its first mount. Remount when they change.
    const permissions=JSON.stringify(data.guest.permissions);
    if(mountedPermissions&&mountedPermissions!==permissions)window.PinpointPublicReview.unmount();
    mountedPermissions=permissions;
    window.PinpointPublicReview.mount({
      isolationVersion:1,
      permissions:data.guest.permissions,
      root:pinpointRoot,threadId:data.share.threadId,target,csrf,proxyBase,
      stateUrl:'./api/state',feedbackUrl:'./api/feedback',navigationUrl:'./api/navigation',
      screenshotUrl:'./api/pinpoint-screenshot',screenshotUploadUrl:'./api/preview-screenshot-upload'
    });
    if(window.PinpointPublicReview.updateState)window.PinpointPublicReview.updateState(data);
  }
  finishBoot();
  if(!stream&&!streamTimer)startStream();
}
async function poll(){try{if(!streaming||reviewing||Date.now()-lastStateAt>=30000){lastStateAt=Date.now();await loadState()}}catch{if(knownExpiresAt>0&&Date.now()>=knownExpiresAt)showUnavailable();else if(document.body.classList.contains('booting'))bootStatus.textContent='Reconnecting…';else{expiry.textContent='Reconnecting…';expiryPill.title=''}}finally{if(!stopped)setTimeout(poll,2000)}}
joinButton.addEventListener('click',async()=>{if(joining||!invite)return;joining=true;joinButton.disabled=true;const code=invite;invite='';let joined=false;try{joined=await redeem(code);if(joined){session+=1;dropStream(true)}}catch{invite=code;inviteError='Could not reach the shared session. Try again.'}finally{joining=false;joinButton.disabled=false}if(joined){joinButton.classList.add('hidden');hasLoaded=false;loadState().catch(()=>{})}else if(!stopped)showSignIn()});
// Reviewers write in the composer. The server checks every send again.
function setComposer(){composer.classList.toggle('hidden',!canMessage);composerSend.disabled=sending||!composerText.value.trim()}
function fitComposer(){if(window.CSS&&CSS.supports&&CSS.supports('field-sizing','content'))return;composerText.rows=Math.min(8,Math.max(1,composerText.value.split('\n').length))}
function composerFail(text){composerError.textContent=text;composerError.classList.toggle('hidden',!text)}
function newClientId(){const bytes=new Uint8Array(12);crypto.getRandomValues(bytes);return Array.from(bytes,(byte)=>byte.toString(16).padStart(2,'0')).join('')}
// A retry of the same text keeps its id, so the server stores it once.
async function sendMessage(){const text=composerText.value;if(sending||!canMessage||!text.trim())return;if(!clientId||clientText!==text){clientId=newClientId();clientText=text}sending=true;setComposer();composerFail('');try{const response=await fetch('./api/message',{method:'POST',headers:{'content-type':'application/json','x-share-csrf':csrf},body:JSON.stringify({text,clientId})});if(response.ok){if(composerText.value===text)composerText.value='';clientId='';clientText='';fitComposer();followNext=true;if(!streaming)loadState().catch(()=>{});return}if(response.status===401){showSignIn();return}if(response.status===404||response.status===410){showUnavailable();return}const data=await response.json().catch(()=>({}));composerFail(String(data.error||'Could not send. Try again.'));if(response.status===403)loadState().catch(()=>{})}catch{composerFail('Could not send. Try again.')}finally{sending=false;setComposer()}}
composer.addEventListener('submit',(event)=>{event.preventDefault();sendMessage()});
composerText.addEventListener('keydown',(event)=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&event.keyCode!==229){event.preventDefault();sendMessage()}});
composerText.addEventListener('input',()=>{composerFail('');fitComposer();setComposer()});
poll();
`;

function cspHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
}

export const GUEST_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' ${cspHash(GUEST_SCRIPT)}`,
  `style-src 'self' ${cspHash(MINIMAL_STYLE)} ${cspHash(GUEST_STYLE)}`,
  "img-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

const unavailableHeading = "This shared session is unavailable.";
const unavailableDescription =
  "This link was revoked, expired, or does not exist. Ask the owner for a new link.";

const faviconLinks = `<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" media="(prefers-color-scheme: light)" />
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32-dark.png" media="(prefers-color-scheme: dark)" />`;

function minimalPage(
  title: string,
  heading: string,
  description: string | null,
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
${faviconLinks}
<style>${MINIMAL_STYLE}</style>
</head>
<body><main><h1>${heading}</h1>${description ? `<p>${description}</p>` : ""}</main></body>
</html>`;
}

export const LANDING_PAGE_HTML = minimalPage(
  "AI chat session sharing",
  "AI chat session sharing",
  "Private, temporary links for sharing AI conversations.",
);

export function renderUnavailablePage(): string {
  return minimalPage(
    "Shared session unavailable",
    unavailableHeading,
    unavailableDescription,
  );
}

/**
 * The guest page is always the same plain shell. Its script checks the
 * session with a same-origin call, so a SameSite=Strict cookie still works
 * when the link was opened from another site.
 */
export function renderGuestPage(reviewEnabled: boolean): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Shared session</title>
${faviconLinks}
${reviewEnabled ? '<link rel="stylesheet" href="./pinpoint-styles.css" />' : ""}
<style>${GUEST_STYLE}</style>
</head>
<body class="booting" data-pane="preview">
<div id="boot" class="boot" role="status"><span id="boot-status">Opening shared session…</span></div>
<div id="login" class="login hidden">
  <div class="login-inner"><h1>Private session</h1><p id="login-text">This share uses personal invite links. Ask the owner for a new link.</p>
  <button id="join" class="primary hidden" type="button">Join</button></div>
</div>
<div id="unavailable" class="unavailable hidden"><div class="unavailable-inner"><h1>${unavailableHeading}</h1><p>${unavailableDescription}</p></div></div>
<div id="proxy-error" class="proxy-error hidden" role="alert"></div>
<div id="shared-session" class="shell hidden">
  <header class="topbar"><div class="session-title"><strong id="title">Shared session</strong></div><nav class="pane-switch" aria-label="Show"><button id="show-conversation" type="button" aria-label="Conversation" aria-pressed="false"><span class="full" aria-hidden="true">Conversation</span><span class="short" aria-hidden="true">Chat</span></button><button id="show-preview" type="button" aria-pressed="true">Preview</button></nav><div class="meta"><span id="guest-pill" class="pill guest-pill hidden"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="5.5" r="2.75"/><path d="M2.75 13.75c.7-2.6 2.8-4.25 5.25-4.25s4.55 1.65 5.25 4.25"/></svg><span id="guest-name" class="pill-label"></span></span><span id="expiry-pill" class="pill time-pill"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.5V8l2.5 1.5"/></svg><span id="expiry" class="pill-label">Connecting…</span></span></div></header>
    <div class="panes">
    <section class="conversation-pane" aria-label="Conversation">
      <div class="conversation-body">
      <div id="conversation" class="scroller"><main id="layout" class="layout"><div id="timeline" class="timeline"><div class="empty">Connecting…</div></div><div id="working" class="working" role="status" aria-live="polite">Working…</div></main></div>
      <button id="new-activity" class="new-activity hidden" type="button" aria-label="Jump to latest"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 3.5v9M4.5 9 8 12.5 11.5 9"/></svg><span>Latest</span></button>
      </div>
      <form id="composer" class="composer hidden" novalidate><div class="composer-box"><textarea id="composer-text" rows="1" maxlength="2000" placeholder="Message" aria-label="Message"></textarea><button id="composer-send" class="composer-send" type="submit" aria-label="Send" disabled><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7"/></svg></button></div><p id="composer-error" class="composer-error hidden" role="alert"></p></form>
    </section>
    <section id="pinpoint-stage" class="pinpoint-stage hidden" aria-label="Preview"><div id="pinpoint-root" class="pinpoint-root"></div></section>
  </div>
</div>
${reviewEnabled ? '<script src="./pinpoint-controller.js"></script>' : ""}
<script>${GUEST_SCRIPT}</script>
</body>
</html>`;
}
