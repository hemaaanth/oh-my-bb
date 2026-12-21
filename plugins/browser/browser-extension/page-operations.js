// Observations contain untrusted page content. Handles identify observed DOM nodes, not selectors.
export function observePage(delta = false) {
  const old = globalThis.__bbObservation;
  const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && s.visibility !== 'hidden' && s.display !== 'none'; };
  const nodes = [...document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="checkbox"],[role="option"],[contenteditable="true"]')].filter(visible).slice(0, 120);
  const describe = el => ({ tag: el.tagName.toLowerCase(), type: el.type || el.getAttribute('role') || '', name: (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 160), value: el.type === 'password' ? undefined : String(el.value ?? '').slice(0, 160), checked: !!el.checked, disabled: !!el.disabled, options: el.tagName === 'SELECT' ? [...el.options].slice(0, 40).map(o => ({ value: o.value, text: o.text })) : undefined });
  const readContext = () => {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT); const parts = []; let text, count = 0, length = 0;
    while ((text = walker.nextNode()) && count++ < 4000 && length < 5000) { if (!text.textContent.trim() || !visible(text.parentElement)) continue; const range = document.createRange(); range.selectNodeContents(text); const r = range.getBoundingClientRect(); if (r.bottom <= 0 || r.top >= innerHeight) continue; const value = text.textContent.replace(/\s+/g, ' ').trim(); parts.push(value); length += value.length; }
    return parts.join(' ').slice(0, 5000);
  };
  const context = readContext();
  const revision = crypto.randomUUID();
  const rows = nodes.map((el, index) => ({ id: 'e' + index, ...describe(el) }));
  const semantic = JSON.stringify({ url: location.href, context, rows });
  globalThis.__bbObservation = { revision, nodes, describe, visible, readContext, semantic, context, url: location.href, rows, consumed: false, document };
  if (delta && old && old.document === document) {
    const changed = rows.filter((row, index) => JSON.stringify(row) !== JSON.stringify(old.rows[index]));
    const diff = { kind: 'delta', baseRevision: old.revision, revision, url: location.href, text: old.context === context ? undefined : context, changed, removed: old.rows.slice(rows.length).map(row => row.id), unchanged: rows.length - changed.length };
    if (JSON.stringify(diff).length < JSON.stringify(rows).length + context.length) return diff;
  }
  return { kind: 'full', revision, url: location.href, title: document.title, text: context, controls: rows, truncated: nodes.length === 120 };
}

export function guardPage(action) {
  const o = globalThis.__bbObservation;
  if (!o || o.consumed || action.revision !== o.revision || o.document !== document) throw Error('Observation expired or already consumed; observe again');
  const index = /^e(\d+)$/.exec(action.target || '')?.[1];
  const node = index === undefined ? null : o.nodes[Number(index)];
  if (!node?.isConnected || !o.visible(node)) throw Error('Observed target no longer exists or is not visible');
  if (o.nodes.some(el => !el.isConnected)) throw Error('Observed controls were replaced; observe again');
  const rows = o.nodes.map((el, i) => ({ id: 'e' + i, ...o.describe(el) }));
  const context = o.readContext();
  if (JSON.stringify({ url: location.href, context, rows }) !== o.semantic) {const changed=rows.filter((row,index)=>JSON.stringify(row)!==JSON.stringify(o.rows[index])).map(row=>row.id);throw Error('Page changed; observe again (url='+String(location.href!==o.url)+', visible text='+String(context!==o.context)+', controls='+changed.join(',')+')');}
  if (node.disabled || node.getAttribute('aria-disabled') === 'true') throw Error('Observed control is disabled');
  const rect = node.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  const top = document.elementFromPoint(x, y);
  if (!top || !(node === top || node.contains(top))) throw Error('Observed target is covered; inspect before acting');
  if (!['click', 'fill', 'select', 'check'].includes(action.operation)) throw Error('Unsupported guarded operation');
  if (action.operation === 'fill' && !node.matches('input:not([type=password]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]')) throw Error('Not an observed text control; password entry needs manual handoff');
  if (action.operation === 'fill' && (node.readOnly || node.matches('input[type=file],input[type=hidden],input[type=submit],input[type=button],input[type=reset],input[type=image]'))) throw Error('Observed control cannot be filled');
  if (action.operation === 'select' && (node.tagName !== 'SELECT' || !o.rows[Number(index)].options.some(option => option.value === action.value))) throw Error('Option was not observed');
  if (action.operation === 'check' && !node.matches('input[type=checkbox],input[type=radio]')) throw Error('Not a checkable control');
  o.consumed = true; // Consume before any input; uncertain transport results must never replay it.
  if (action.operation === 'fill') {
    node.focus({ preventScroll: true });
    if (node.isContentEditable) node.textContent = String(action.value ?? '');
    else { const setter = Object.getOwnPropertyDescriptor(node.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set; setter.call(node, String(action.value ?? '')); }
    node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (action.operation === 'select') { node.value = action.value; node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true })); }
  else if (action.operation === 'check') { if (node.checked !== !!action.value) node.click(); }
  else node.click();
  return { performed: action.operation, target: action.target, consumed: true, verify: 'Take a fresh observation and check the requested outcome' };
}

// A bounded readiness signal, not proof that a site's background requests finished.
export function settlePage(timeout = 3000) {
  return new Promise(resolve => {
    const start = performance.now();
    let lastMutation = start;
    const observer = new MutationObserver(() => { lastMutation = performance.now(); });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const poll = () => {
      const now = performance.now();
      const ready = document.readyState === 'complete' && now - lastMutation >= 200;
      if (ready || now - start >= timeout) {
        observer.disconnect();
        resolve({ ready, readyState: document.readyState, ms: Math.round(now - start), url: location.href });
      } else setTimeout(poll, Math.min(50, timeout - (now - start)));
    };
    poll();
  });
}

export function fillPage(selector, value) {
  const node = document.querySelector(selector);
  if (!node) throw Error('No matching control');
  if (node.matches(':disabled') || node.getAttribute('aria-disabled') === 'true') throw Error('Control is disabled');
  if (node.readOnly) throw Error('Control is readonly');
  const input = node.tagName === 'INPUT', textarea = node.tagName === 'TEXTAREA';
  if (input && ['checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image', 'hidden'].includes(node.type)) throw Error('Control has no text value; use its dedicated action');
  if (!input && !textarea && !node.isContentEditable) throw Error('Expected an input, textarea or contenteditable');
  node.scrollIntoView({ block: 'nearest' });
  const rect = node.getBoundingClientRect();
  const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  if (!rect.width || !rect.height || !(top === node || node.contains(top))) throw Error('Control is hidden or covered');
  if (input || textarea) {
    const probe = node.cloneNode();
    probe.value = value;
    if (probe.value !== value) throw Error('Control rejected the supplied value');
  }
  node.focus({ preventScroll: true });
  if (node.isContentEditable) node.textContent = value;
  else {
    const proto = textarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value);
    if (node.value !== value) throw Error('Control rejected the supplied value');
  }
  node.dispatchEvent(new Event('input', { bubbles: true }));
  node.dispatchEvent(new Event('change', { bubbles: true }));
  return { filled: true };
}

export async function pageOperation(call, argv, { owned = true, dialog = null } = {}) {
  const [command, ...args] = argv;
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text + ': ' + (result.exceptionDetails.exception?.description || 'page evaluation failed'));
    return result.result?.value;
  };
  // OMP whileDrawing technique (MIT, see THIRD-PARTY-NOTICES). Keep background
  // tabs drawing for this one capture without activating or revealing them.
  const capture = async options => {
    try {
      await call('Page.startScreencast', {format:'jpeg',quality:1,maxWidth:1,maxHeight:1});
      return await call('Page.captureScreenshot', options);
    } finally { await call('Page.stopScreencast').catch(() => {}); }
  };
  if (owned && command !== 'dialog' && command !== 'viewer' && !dialog) await call('Emulation.setFocusEmulationEnabled', { enabled: true });
  if (command === 'viewer') {
    const action = JSON.parse(args.join(' '));
    if (dialog) {
      if (action.type === 'frame') return {data:'',dialog};
      if (action.type !== 'dialog') throw Error('Resolve the open dialog first');
    } else {
      const documentId = async () => (await call('Page.getFrameTree')).frameTree.frame.loaderId;
      const document = await documentId();
      if (!document) throw Error('Page unavailable');
      if (action.type === 'frame') {
        const {cssVisualViewport: viewport} = await call('Page.getLayoutMetrics');
        const {data} = await capture({format:'jpeg',quality:85,captureBeyondViewport:false});
        if (document !== await documentId()) throw Error('Page changed while capturing');
        return {data,document,width:viewport.clientWidth,height:viewport.clientHeight,pointerButtons:true};
      }
      if (action.document !== document) throw Error('Page changed before input');
      if(owned)await call('Emulation.setFocusEmulationEnabled',{enabled:true});
    }
    if(action.type==='scroll'){
      if(!Number.isFinite(action.deltaY)||Math.abs(action.deltaY)>1000)throw Error('Invalid viewer scroll');
      return call('Input.dispatchMouseEvent',{type:'mouseWheel',x:action.x,y:action.y,deltaX:0,deltaY:action.deltaY});
    }
    if(action.type==='dialog'){if(!dialog)throw Error('No pending JavaScript dialog');return call('Page.handleJavaScriptDialog',{accept:!!action.accept,promptText:String(action.promptText||'').slice(0,4096)});}
    if (action.type === 'text') return call('Input.insertText', {text:String(action.text || '').slice(0,4096)});
    if (action.type === 'key') {
      const key=String(action.key||'').slice(0,40), codes={Enter:13,Tab:9,Escape:27,Backspace:8,Delete:46,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Home:36,End:35,PageUp:33,PageDown:34};
      const modifiers=(action.modifiers||[]).reduce((n,m)=>n|({Alt:1,Control:2,Meta:4,Shift:8}[m]||0),0);
      const event={key,modifiers,windowsVirtualKeyCode:codes[key]||(key.length===1?key.toUpperCase().charCodeAt(0):0)};
      await call('Input.dispatchKeyEvent',{...event,type:'keyDown',...(key==='Enter'?{text:'\r'}:{})});
      return call('Input.dispatchKeyEvent',{...event,type:'keyUp'});
    }
    const {event, button = 'left', buttons = event === 'up' ? 0 : 1, modifiers = 0, clickCount = 1, trail = []} = action;
    const point = p => p && [p.x,p.y].every(n => Number.isFinite(n) && n >= 0 && n <= 16384);
    if (action.type !== 'pointer' || !['up','down','move','tap'].includes(event) || !point(action) ||
        !['left','middle','right'].includes(button) || !Number.isInteger(buttons) || buttons < 0 || buttons > 7 ||
        !Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15 || ![1,2,3].includes(clickCount) ||
        !Array.isArray(trail) || trail.length > 63 || (event !== 'move' && trail.length) || !trail.every(point)) throw Error('Invalid viewer input');
    // A host command opens one debugger session. Touch state cannot cross sessions.
    if (action.event === 'tap') {
      await call('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:action.x,y:action.y}]});
      return call('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    }
    if (event === 'move') {
      const held = buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none';
      const points = [...trail,action];
      // Only pipeline under sustained pressure. Chromium can combine simultaneous moves.
      const step = points.length > 32 ? 2 : 1;
      for (let start = 0; start < points.length; start += step) {
        await Promise.all(points.slice(start, start + step).map(({x,y}) =>
          call('Input.dispatchMouseEvent', {type:'mouseMoved',x,y,button:held,buttons,modifiers})));
      }
      return {};
    }
    return call('Input.dispatchMouseEvent', {type:event === 'up' ? 'mouseReleased' : 'mousePressed',x:action.x,y:action.y,buttons,button,clickCount,modifiers});
  }
  if (command === 'settle') {
    const timeout = args.length ? Number(args[0]) : 3000;
    if (args.length > 1 || !Number.isInteger(timeout) || timeout < 0 || timeout > 10000) throw Error('Use settle [timeout-ms], between 0 and 10000');
    return evaluate('(' + settlePage + ')(' + timeout + ')');
  }
  if (command === 'fill') return evaluate('(' + fillPage + ')(' + JSON.stringify(args[0]) + ',' + JSON.stringify(args[1] || '') + ')');
  if (command === 'observe') return evaluate('(' + observePage + ')(' + JSON.stringify(args.includes('--delta')) + ')');
  if (command === 'act') return evaluate('(' + guardPage + ')(' + JSON.stringify(JSON.parse(args.join(' '))) + ')');
  if (command === 'eval') return evaluate(args.join(' '));
  if (command === 'snapshot' || command === 'read') {
    if (command === 'read') return evaluate('document.body.innerText.slice(0,32000)');
    const result = await call('Accessibility.getFullAXTree');
    return result.nodes.filter(n => !n.ignored).slice(0, 500).map(n => ({ role: n.role?.value, name: n.name?.value, value: n.role?.value === 'textbox' && n.properties?.some(p => p.name === 'protected' && p.value?.value) ? undefined : n.value?.value }));
  }
  if (['open', 'goto', 'navigate'].includes(command)) {
    const url = new URL(args[0]); if (!['http:', 'https:', 'about:', 'data:'].includes(url.protocol)) throw Error('Unsupported navigation scheme');
    const result = await call('Page.navigate', { url: url.href }); if (result.errorText) throw Error(result.errorText); return { url: url.href };
  }
  if (command === 'reload') return call('Page.reload');
  if (command === 'dialog') {
    if (!args[0] || args[0] === 'inspect') return { pending: dialog };
    if (!['accept', 'dismiss'].includes(args[0])) throw Error('Use dialog inspect|accept|dismiss [prompt text]');
    if (!dialog) throw Error('No pending JavaScript dialog');
    return call('Page.handleJavaScriptDialog', { accept: args[0] === 'accept', promptText: args[1] || '' });
  }
  if (command === 'screenshot') {
    const scaleIndex = args.indexOf('--scale');
    const scale = scaleIndex < 0 ? 1 : Number(args[scaleIndex + 1]);
    if (!Number.isFinite(scale) || scale < 1 || scale > 4) throw Error('Screenshot scale must be between 1 and 4');
    const full = args.includes('--full');
    if (full && scaleIndex >= 0) throw Error('Screenshot scale cannot be combined with full-page capture');
    const options = {format:'png',captureBeyondViewport:full};
    if (scale !== 1) {
      const metrics = await call('Page.getLayoutMetrics');
      const viewport = metrics.cssVisualViewport || metrics.visualViewport;
      if (!viewport?.clientWidth || !viewport?.clientHeight) throw Error('Screenshot viewport is unavailable');
      options.clip = {x:0,y:0,width:viewport.clientWidth,height:viewport.clientHeight,scale};
    }
    return capture(options);
  }
  if (command === 'press' || command === 'key') { await call('Input.dispatchKeyEvent', { type: 'keyDown', key: args[0] }); await call('Input.dispatchKeyEvent', { type: 'keyUp', key: args[0] }); return { key: args[0] }; }
  if (command === 'scroll') return call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 100, y: 100, deltaX: 0, deltaY: (args[0] === 'up' ? -1 : 1) * Math.min(Number(args[1]) || 500, 10000) });
  if (['click', 'type', 'hover', 'check', 'uncheck', 'select', 'focus'].includes(command)) {
    const selector = args[0];
    const point = await evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); if(!e) throw Error('No matching control'); e.scrollIntoView({block:'nearest'}); const r=e.getBoundingClientRect(); const top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2); if(!r.width||!r.height||!(top===e||e.contains(top))) throw Error('Control is hidden or covered'); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    if (command === 'hover') return call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    if (command === 'type') { await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus({preventScroll:true})`); return call('Input.insertText', { text: args[1] || '' }); }
    if (command === 'focus') return evaluate(`document.querySelector(${JSON.stringify(selector)}).focus({preventScroll:true})`);
    if (command === 'select') return evaluate(`(() => {const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(args[1])};e.dispatchEvent(new Event('change',{bubbles:true}));return e.value;})()`);
    if (command === 'check' || command === 'uncheck') { const checked = await evaluate(`document.querySelector(${JSON.stringify(selector)}).checked`); if (checked === (command === 'check')) return { checked }; }
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }); return { clicked: true };
  }
  throw Error('Unsupported relay command; use observe/act, snapshot, eval, screenshot, navigation or an isolated session for the general agent-browser engine');
}
