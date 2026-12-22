// One live viewer for one thread page. trusted-browser checks the thread and
// browser before it starts this process. Input lines arrive on stdin. Frames,
// tab lists and input results leave on stdout as JSON lines. Every input
// checks the hold, the selected page and its document again.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pageOperation } from '../browser-extension/page-operations.js';

export const DROP_FILE_LIMIT = 100 * 1024 * 1024;
export const DROP_FILES = 16;
const DROP_CHUNK = 1024 * 1024;
const id = /^[A-Za-z0-9_-]{1,128}$/;

export function dropName(name) {
  const clean = String(name ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').replace(/^\.+/, '_').trim().slice(0, 200);
  return clean || 'file';
}

// Put a newer pointer move into an older one that has not run yet. Both must be
// moves on the same page with the same buttons and modifiers. A drag keeps the
// older point in its trail, so the page still sees the path. A hover needs only
// the newest point. Returns false when the two cannot merge.
export function mergeMove(older, newer) {
  const move = action => action?.type === 'pointer' && action.event === 'move';
  if (!move(older) || !move(newer) || older.current !== newer.current || older.document !== newer.document ||
    older.buttons !== newer.buttons || older.modifiers !== newer.modifiers) return false;
  let trail = [];
  if (newer.buttons) {
    trail = [...(older.trail ?? []), { x: older.x, y: older.y }, ...(newer.trail ?? [])];
    while (trail.length > 63) trail = trail.filter((_, i) => i % 2 === 0);
  }
  Object.assign(older, newer);
  if (trail.length) older.trail = trail; else delete older.trail;
  return true;
}

export function viewerStream(config, { input = process.stdin, write = line => process.stdout.write(line + '\n'), busy = () => process.stdout.writableNeedDrain, drained = fn => process.stdout.once('drain', fn) } = {}) {
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  let ws, next = 0, session, current, document, navigated = 0, closed = false, size = { width: 1920, height: 1080 };
  let pendingFrame = null, tabs = [], dialog = null, work = Promise.resolve(), meta = '', timer, waitingMove = null;
  const pending = new Map(), drops = new Map();
  const end = code => {
    if (closed) return; closed = true; clearInterval(timer);
    for (const drop of drops.values()) { for (const fd of drop.fds) try { closeSync(fd); } catch { } rmSync(drop.dir, { recursive: true, force: true }); }
    try { ws?.close(); } catch { }
    finish(code);
  };
  const call = (method, params = {}, sessionId, timeoutMs = 15000) => new Promise((resolve, reject) => {
    if (closed) return reject(Error('Viewer closed'));
    const n = ++next, timer = setTimeout(() => { pending.delete(n); reject(Error(method + ' deadline')); }, timeoutMs);
    pending.set(n, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const send = value => write(JSON.stringify(value));
  // Keep only the newest frame while the host reads slowly. Never drop results.
  const flushFrame = () => {
    if (!pendingFrame || closed) return;
    if (busy()) return;
    const frame = pendingFrame; pendingFrame = null; send(frame);
    if (busy()) drained(flushFrame);
  };
  const record = () => { try { const value = JSON.parse(readFileSync(config.recordPath, 'utf8')); return value?.browserKey === config.browserKey ? value : null; } catch { return null; } };
  const held = () => existsSync(config.holdPath);
  const selection = () => { try { return JSON.parse(readFileSync(config.holdPath, 'utf8')).targetId; } catch { return undefined; } };
  async function owned() {
    const value = record();
    if (!value) return null;
    const targets = (await call('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    const list = [], known = value.tabOrder || Object.values(value.sessions || {});
    for (const target of targets) {
      if (!known.includes(target.targetId)) continue;
      try { if ((await call('Browser.getWindowForTarget', { targetId: target.targetId })).windowId === value.windowId) list.push(target); } catch { }
    }
    // OAuth popups belong to the opener.
    const ids = new Set(list.map(t => t.targetId));
    for (const parent of list) for (const t of targets) if (t.openerId === parent.targetId && !ids.has(t.targetId)) { ids.add(t.targetId); list.push(t); }
    const order = value.tabOrder || [];
    list.sort((a, b) => {
      const ai = order.indexOf(a.targetId), bi = order.indexOf(b.targetId);
      return (ai < 0 ? order.length : ai) - (bi < 0 ? order.length : bi) || a.targetId.localeCompare(b.targetId);
    });
    const selected = selection();
    return { list, target: list.some(t => t.targetId === selected) ? selected : value.sessions?.[value.lastSession] };
  }
  async function screencast() {
    if (!session) return;
    await call('Page.stopScreencast', {}, session).catch(() => { });
    await call('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 }, session);
  }
  async function attach(targetId) {
    if (session) { const old = session; session = undefined; await call('Target.detachFromTarget', { sessionId: old }).catch(() => { }); }
    current = targetId; document = undefined;
    session = (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await call('Page.enable', {}, session);
    document = (await call('Page.getFrameTree', {}, session)).frameTree.frame.loaderId;
    navigated = Date.now() / 1000;
    await screencast();
  }
  async function refresh() {
    const state = await owned();
    if (!state) { send({ type: 'closed', reason: 'Thread browser is no longer open' }); return end(0); }
    tabs = state.list.map(t => ({ id: t.targetId, title: t.title, url: t.url }));
    if (!state.target || !tabs.some(t => t.id === state.target)) { send({ type: 'closed', reason: 'Thread page unavailable' }); return end(0); }
    if (state.target !== current) await attach(state.target);
    let next = null;
    try { next = JSON.parse(readFileSync(config.dialogPath, 'utf8')); } catch { }
    dialog = next?.targetId === current ? next : null;
    const value = JSON.stringify({ type: 'meta', tabs, current, dialog });
    if (value !== meta) { meta = value; write(value); }
  }
  async function act(message) {
    const { action } = message;
    if (!held()) throw Error('Viewer expired; this thread is not paused');
    if (action.type === 'tab') {
      if (action.current !== current) throw Error('The selected page changed');
      const state = await owned();
      if (!state?.list.some(t => t.targetId === action.target)) throw Error('Viewer target does not belong to this thread');
      const path = config.holdPath, temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ targetId: action.target }), { mode: 0o600 }); chmodSync(temporary, 0o600); renameSync(temporary, path);
      meta = ''; return refresh();
    }
    if (action.current !== current || !session) throw Error('The selected page changed');
    await pageOperation((method, params) => call(method, params, session), ['viewer', JSON.stringify(action)], { dialog });
  }
  // Files go to a private folder that closes with the browser, as voxl drops do.
  async function drop(message) {
    if (message.type === 'drop-start') {
      if (!held()) throw Error('Viewer expired; this thread is not paused');
      if (!id.test(message.id) || drops.has(message.id) || drops.size > 2) throw Error('Invalid drop');
      const files = message.files;
      if (!Array.isArray(files) || !files.length || files.length > DROP_FILES || !files.every(f => Number.isInteger(f?.size) && f.size >= 0 && f.size <= DROP_FILE_LIMIT)) throw Error('Drop up to 16 files of 100 MiB each');
      mkdirSync(config.dropsDir, { recursive: true, mode: 0o700 }); chmodSync(config.dropsDir, 0o700);
      const dir = join(config.dropsDir, randomBytes(12).toString('hex'));
      mkdirSync(dir, { mode: 0o700 });
      const used = new Set(), paths = files.map(f => {
        let name = dropName(f.name), n = 1;
        while (used.has(name)) name = `${n++}-${dropName(f.name)}`;
        used.add(name); return join(dir, name);
      });
      const fds = paths.map(path => openSync(path, 'wx', 0o600));
      drops.set(message.id, { dir, files, paths, fds, written: files.map(() => 0), x: message.x, y: message.y, current: message.current, document: message.document });
      return;
    }
    const state = drops.get(message.id);
    if (!state) throw Error('Unknown drop');
    try {
      if (message.type === 'drop-chunk') {
        // Chunks arrive in order on one line queue, so plain appends are enough.
        const file = message.file, data = Buffer.from(String(message.data ?? ''), 'base64');
        if (!Number.isInteger(file) || state.fds[file] === undefined) throw Error('Invalid drop chunk');
        if (data.length > DROP_CHUNK || state.written[file] + data.length > state.files[file].size) throw Error('Drop size mismatch');
        writeSync(state.fds[file], data); state.written[file] += data.length;
        // The panel waits for each chunk result, so uploads never outrun the disk.
        return;
      }
      if (message.type !== 'drop-end') throw Error('Drop cancelled');
      for (const fd of state.fds.splice(0)) closeSync(fd);
      if (state.written.some((n, i) => n !== state.files[i].size)) throw Error('Drop size mismatch');
      drops.delete(message.id);
      if (!held()) throw Error('Viewer expired; this thread is not paused');
      if (state.current !== current || !session) throw Error('The selected page changed');
      if ((await call('Page.getFrameTree', {}, session)).frameTree.frame.loaderId !== state.document) throw Error('Page changed before input');
      const data = { items: [], files: state.paths, dragOperationsMask: 1 | 2 | 16 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) await call('Input.dispatchDragEvent', { type, x: state.x, y: state.y, data }, session);
    } catch (error) {
      for (const fd of state.fds.splice(0)) try { closeSync(fd); } catch { }
      drops.delete(message.id); rmSync(state.dir, { recursive: true, force: true });
      throw error;
    }
  }
  // The panel can send pointer moves faster than the page takes them. A move
  // that has not started yet takes the newer move in its place, so a click
  // never waits behind a long line of old moves.
  function handle(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.type === 'resize') {
      const width = Math.round(message.width), height = Math.round(message.height);
      if (!(width >= 64 && width <= 7680 && height >= 64 && height <= 4320)) return;
      size = { width, height };
      work = work.then(screencast).catch(() => { });
      return;
    }
    if (waitingMove && mergeMove(waitingMove.message.action, message?.type === 'input' && message.action)) {
      waitingMove.seqs.push(message.seq);
      return;
    }
    const entry = { message, seqs: [message?.seq] };
    waitingMove = message?.type === 'input' && message.action?.type === 'pointer' && message.action.event === 'move' ? entry : null;
    work = work.then(async () => {
      if (waitingMove === entry) waitingMove = null;
      if (closed) return;
      let result = { ok: true };
      try {
        if (message?.type === 'input') await act(message);
        else if (String(message?.type).startsWith('drop-')) await drop(message);
        else return;
      } catch (error) {
        result = { ok: false, error: String(error?.message || 'Input failed').slice(0, 200) };
      }
      // Every merged move gets the result of the one command that carried it.
      for (const seq of entry.seqs) send({ type: 'result', seq, ...result });
    });
  }
  (async () => {
    const version = await (await fetch('http://127.0.0.1:' + config.port + '/json/version')).json();
    const url = new URL(version.webSocketDebuggerUrl);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port) !== config.port) throw Error('nonlocal debugger');
    if (url.pathname !== config.browserKey) throw Error('Browser changed');
    ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    ws.onclose = () => end(0);
    ws.onmessage = event => {
      const data = JSON.parse(event.data);
      const p = data.id && pending.get(data.id);
      if (p) { pending.delete(data.id); clearTimeout(p.timer); return data.error ? p.reject(Error(data.error.message)) : p.resolve(data.result); }
      if (data.sessionId !== session) return;
      if (data.method === 'Page.screencastFrame') {
        void call('Page.screencastFrameAck', { sessionId: data.params.sessionId }, session).catch(() => { });
        const m = data.params.metadata;
        // A frame swapped before the navigation can still show the old page.
        if (!document || m.timestamp && m.timestamp < navigated) return;
        pendingFrame = { type: 'frame', data: data.params.data, document, current, width: m.deviceWidth, height: m.deviceHeight, pointerButtons: true };
        flushFrame();
      } else if (data.method === 'Page.frameNavigated' && !data.params.frame.parentId) {
        document = data.params.frame.loaderId; navigated = Date.now() / 1000; pendingFrame = null;
      } else if (data.method === 'Inspector.detached' || data.method === 'Page.javascriptDialogOpening') {
        void refresh().catch(() => end(1));
      }
    };
    await refresh();
    timer = setInterval(() => { work = work.then(refresh).catch(() => end(1)); }, 1000);
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', handle);
    lines.on('close', () => { void work.finally(() => end(0)); });
  })().catch(error => {
    send({ type: 'closed', reason: String(error?.message || 'Viewer unavailable').slice(0, 200) });
    end(1);
  });
  return finished;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = JSON.parse(process.argv[2] || '{}');
  if (!Number.isInteger(config.port) || !config.recordPath || !config.holdPath || !config.dialogPath || !config.dropsDir || !config.browserKey) {
    process.stderr.write('invalid viewer stream config\n'); process.exit(2);
  }
  // The host closed its end. Stop instead of writing into a broken pipe.
  process.stdout.on('error', () => process.exit(0));
  viewerStream(config).then(code => process.exit(code));
}
