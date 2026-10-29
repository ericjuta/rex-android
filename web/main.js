import {normalizeHost} from './socket.js';
import {RexClient, TerminalStream} from './rex-client.js';
import {createTerminal} from './terminal-engine.js';

const $ = id => document.getElementById(id);
const defaultHost = 'https://codex-lb.tail497567.ts.net:9443';
let sessions = [], view = null, windowId = '', blockId = '', clientId = '';
let engine = null, stream = null, generation = 0, canType = false, fontSize = 14;
let selecting = false, refreshTimer, resizeTimer, dataRetry, suspended = false;
let inputQueue = [], writing = false, ctrl = false, alt = false;
const client = new RexClient({onStatus:status, onReady:bootstrap, onEvent:event});

function notice(text = '') { $('notice').textContent = text; $('notice').hidden = !text; }
function fail(error) { notice(error.message || String(error)); }
function status(state, text) {
  $('connection').dataset.state = state;
  $('connection-text').textContent = state === 'connected' ? 'Connected' : state === 'connecting' ? 'Connecting…' : 'Offline';
  $('connection').title = text;
  if (state !== 'connected') {
    canType = false;
    inputQueue = [];
    stream?.close(); stream = null;
    clearTimeout(dataRetry);
    if (state !== 'connecting') notice(text + (client.intentional ? '' : ' Reconnecting; unsent input is discarded.'));
  }
  updateControls();
  if ($('connect-dialog').open && ['error','offline'].includes(state)) $('connect-error').textContent = text;
}
function updateControls() {
  for (const id of ['new-session','new-window','split']) $(id).disabled = !client.ready || (id !== 'new-session' && !view);
  for (const id of ['keyboard','paste','ctrl','alt']) $(id).disabled = !canType;
  document.querySelectorAll('[data-key]').forEach(button => button.disabled = !canType);
}
function button(text, active, action) {
  const node = document.createElement('button');
  node.textContent = text;
  node.setAttribute('aria-current',String(active));
  node.onclick = () => Promise.resolve(action()).catch(fail);
  return node;
}
function render() {
  $('sessions').replaceChildren(...sessions.map(s => button(`›  ${s.label || 'Untitled'}`, view?.session_id === s.session_id, () => selectSession(s.session_id))));
  $('windows').replaceChildren(...(view?.windows || []).map((w,i) => button(w.label || `Tab ${i+1}`,w.window_id === windowId,() => selectWindow(w.window_id))));
  const selected = view?.windows?.find(w=>w.window_id === windowId);
  const blocks = selected?.layers?.flatMap(l=>l.blocks || []) || [];
  $('panes').replaceChildren(...blocks.map((b,i) => button(b.label || `Pane ${i+1}`,b.block_id === blockId,()=>selectBlock(b.block_id))));
  const block = blocks.find(b=>b.block_id === blockId);
  $('pane-title').textContent = block?.label || (block ? 'Terminal' : 'Your remote workspace');
  $('empty').hidden = !!block;
  if (!block) {
    $('empty').querySelector('h1').textContent = client.ready ? 'A place to start.' : 'Development, untethered.';
    $('empty').querySelector('p').textContent = client.ready ? 'Create a session or open a new tab to start a shell.' : 'Connect to Rex on your tailnet. Your sessions stay on the host.';
    $('empty-connect').textContent = client.ready ? 'New session' : 'Connect a host';
  }
  updateControls();
}
async function bootstrap() {
  stopTerminal();
  const result = await client.call('session.bootstrap',{event_scope:'session', ...(view?.session_id ? {preferred_session_id:view.session_id} : {})});
  clientId = result.client_id;
  sessions = result.attach_all.sessions || [];
  const selected = result.selected_session;
  view = selected?.view || null;
  if (view) {
    windowId = view.windows?.some(w=>w.window_id === windowId) ? windowId : view.active_window_id;
    await refreshSelection();
  } else {windowId=''; blockId=''; render();}
  $('host-label').textContent = new URL(client.host).host;
  $('connect-dialog').close();
  $('connect-error').textContent = '';
  notice();
}
async function selectSession(id) {
  if (selecting || !client.ready) return;
  selecting = true;
  const previous = view?.session_id;
  try {
    stopTerminal();
    const result = await client.call('session.attach',{session_id:id});
    view = result.view;
    windowId = view.active_window_id;
    blockId = '';
    if (previous && previous !== id) await client.call('session.detach',{session_id:previous});
    document.body.classList.remove('sidebar-open');
    await refreshSelection();
  } finally {selecting=false;}
}
async function selectWindow(id) {
  if (id === windowId) return;
  // Local navigation doesn't change the Mac client's active tab or focus.
  windowId = id; blockId = '';
  await refreshSelection();
}
async function refreshSelection() {
  const w = view?.windows?.find(w=>w.window_id === windowId) || view?.windows?.[0];
  windowId = w?.window_id || '';
  const blocks = w?.layers?.flatMap(l=>l.blocks || []) || [];
  const target = blocks.find(b=>b.block_id === blockId) || blocks.find(b=>b.block_id === w?.focused_block_id) || blocks[0];
  render();
  if (target && (target.block_id !== blockId || !stream)) await selectBlock(target.block_id);
  else if (!target) {stopTerminal(); blockId=''; render();}
}
function stopTerminal() {
  ++generation;
  clearTimeout(dataRetry);
  clearTimeout(resizeTimer);
  stream?.close(); stream=null;
  engine?.dispose(); engine=null;
  $('terminal').replaceChildren();
  canType=false; inputQueue=[];
  ctrl=alt=false;
  $('ctrl').setAttribute('aria-pressed','false'); $('alt').setAttribute('aria-pressed','false');
  $('ownership').hidden=true;
  updateControls();
}
async function selectBlock(id) {
  stopTerminal();
  blockId = id;
  const version = generation;
  const sid = view.session_id;
  render();
  const block = view.windows.flatMap(w=>w.layers || []).flatMap(l=>l.blocks || []).find(b=>b.block_id === id);
  if (block?.creator_name && block.creator_name !== 'com.superlogical.terminal') {
    notice('This block is not a terminal. Open a shell tab to use it from Rex Pocket.'); return;
  }
  notice('Loading terminal snapshot…');
  try {
    const created = await createTerminal($('terminal'),{
      fontSize,
      onData: data => sendInput(typeof data === 'string' ? data : new TextDecoder().decode(data)),
      onResize: (cols,rows,cell) => requestResize({cols,rows,...cell}),
      onTitle: title => {if (generation === version) $('pane-title').textContent=title || block?.label || 'Terminal';},
      onReady: () => {if (generation === version) {engine?.fit(); notice(canType ? '' : 'View only — tap Take control to type and resize.');}},
      onRemoteResize: size => {if (generation === version) $('dimensions').textContent=`${size.cols} × ${size.rows}`;},
      onChildExit: code => {if (generation === version) notice(`Remote program exited (${code}).`);},
      onError: error => {if (generation === version) {stream?.close(); canType=false; updateControls(); fail(error);}}
    });
    if (generation !== version) {created.dispose(); return;}
    engine=created;
    const owned = await client.call('session.own_block',{session_id:sid,block_ids:[id],mode:'request'});
    if (generation !== version) return;
    ownership(owned.blocks?.[0]?.owner);
    stream=new TerminalStream(client,sid,id,(bytes,nonce)=>{
      if (version !== generation) return;
      try {engine.ingest(bytes,nonce);}
      catch(error) {stream?.close(); fail(error); canType=false; updateControls();}
    },message=>{
      if (version !== generation) return;
      canType=false; updateControls(); notice(message);
      if (client.ready) dataRetry=setTimeout(()=>selectBlock(id).catch(fail),2000);
    },()=>{if (version === generation) {notice(canType ? '' : 'View only — another client owns this pane. Tap Take control to type and resize.');}});
    await stream.start();
    if (version === generation) engine.fit();
  } catch(error) {if (version===generation) fail(error);}
}
function ownership(owner) {
  canType = owner === clientId;
  $('ownership').hidden=false;
  $('ownership').textContent=canType ? 'Release control' : 'Take control';
  updateControls();
  if (canType && engine) engine.fit();
}
function requestResize(size) {
  if (!canType || !engine || !client.ready || !view || !blockId || !size.cols || !size.rows) return;
  clearTimeout(resizeTimer);
  const epoch=generation, sid=view.session_id, bid=blockId;
  $('dimensions').textContent=`${size.cols} × ${size.rows}`;
  resizeTimer=setTimeout(()=>{
    if (epoch !== generation || !canType) return;
    client.call('com.superlogical.terminal.resize',{session_id:sid,block_id:bid,args:{columns:size.cols,rows:size.rows,
      ...(size.cellWidthPx && size.cellHeightPx ? {cell_width_px:Math.max(1,Math.round(size.cellWidthPx)),cell_height_px:Math.max(1,Math.round(size.cellHeightPx))} : {})}}).catch(fail);
  },120);
}
function sendInput(text, literal=false) {
  if (!canType || !client.ready || !stream || stream.closed) return;
  if (!literal && (ctrl || alt) && Array.from(text).length===1) {
    pressKey(text);
    return;
  }
  if (inputQueue.reduce((n,x)=>n+x.text.length,0)+text.length > 65536) {notice('Input buffer full. Wait for the host before typing more.'); return;}
  inputQueue.push({text,epoch:generation,session:view.session_id,block:blockId});
  void drainInput();
}
async function drainInput() {
  if (writing) return;
  writing=true;
  try {
    while(inputQueue.length) {
      const next=inputQueue.shift();
      if(next.epoch!==generation || !canType || !client.ready) continue;
      await client.call('com.superlogical.terminal.write',{session_id:next.session,block_id:next.block,args:{data:next.text}});
    }
  } catch(error) {inputQueue=[]; fail(error);}
  finally {writing=false;}
}
function event(event) {
  if (event.type === 'session_created' || event.type === 'session_destroyed' || event.type === 'session_moved') {
    client.call('session.list').then(r=>{
      sessions=r.sessions || [];
      if (view && !sessions.some(s=>s.session_id===view.session_id)) {
        stopTerminal(); view=null; windowId=blockId='';
        notice('The session was closed on the host.');
      }
      render();
    }).catch(fail);
  }
  if (event.type !== 'session_event' || event.payload.session_id !== view?.session_id) return;
  const e=event.payload.event;
  if (e.type === 'block_owner_changed' && e.payload.block_id === blockId) ownership(e.payload.owner);
  if (e.type === 'session_view_changed' || ['window_created','window_closed','block_closed','block_label_changed','window_label_changed'].includes(e.type)) {
    clearTimeout(refreshTimer);
    refreshTimer=setTimeout(async()=>{
      const sid=view?.session_id;
      try {
        if (!sid) return;
        const updated=await client.call('session.view',{session_id:sid});
        if(view?.session_id!==sid || updated.revision < view.revision) return;
        view=updated;
        const active=view.windows?.flatMap(w=>w.layers || []).flatMap(l=>l.blocks || []).find(b=>b.block_id===blockId);
        if(active) ownership(active.owner);
        await refreshSelection();
      } catch(error) {fail(error);}
    },80);
  }
}
function showConnection() {
  $('host').value=client.host || window.RexNative?.loadHost() || localStorage.getItem('rex-host') || defaultHost;
  $('connect-error').textContent='';
  if(!$('connect-dialog').open) $('connect-dialog').showModal();
}
$('connect-form').onsubmit=e=>{
  e.preventDefault();
  try {
    const host=normalizeHost($('host').value);
    stopTerminal(); view=null; windowId=blockId=''; render();
    $('connect-error').textContent='Connecting…';
    window.RexNative?.saveHost(host);
    if(!window.RexNative) localStorage.setItem('rex-host',host);
    client.connect(host);
  } catch(error) {$('connect-error').textContent=error.message;}
};
$('close-connect').onclick=()=> $('connect-dialog').close();
$('settings').onclick=showConnection;
$('empty-connect').onclick=()=>client.ready ? showName('session') : showConnection();
$('disconnect').onclick=()=>{client.disconnect(); stopTerminal(); view=null; sessions=[]; blockId=windowId=''; render(); status('offline','Disconnected. Remote sessions are still running.');};
$('menu').onclick=()=>document.body.classList.toggle('sidebar-open');
$('keyboard').onclick=()=>engine?.focus();
$('reopen').onclick=()=>blockId && client.ready && selectBlock(blockId).catch(fail);
$('ownership').onclick=async()=>{
  try {
    const result=await client.call(canType?'session.disown_block':'session.own_block',{session_id:view.session_id,block_ids:[blockId],...(!canType?{mode:'take'}:{})});
    ownership(result.blocks?.[0]?.owner);
    notice(canType?'':'View only. Tap Take control to type.');
  } catch(error) {fail(error);}
};
$('ctrl').onclick=()=>{$('ctrl').setAttribute('aria-pressed',String(ctrl=!ctrl));engine?.focus();};
$('alt').onclick=()=>{$('alt').setAttribute('aria-pressed',String(alt=!alt));engine?.focus();};
const keys={esc:'Escape',tab:'Tab',interrupt:'c',up:'ArrowUp',down:'ArrowDown',right:'ArrowRight',left:'ArrowLeft',home:'Home',end:'End',pgup:'PageUp',pgdn:'PageDown'};
function pressKey(key, interrupt=false) {
  if (!canType || !engine) return;
  const modifiers={ctrl:interrupt || ctrl,alt};
  ctrl=alt=false;
  $('ctrl').setAttribute('aria-pressed','false'); $('alt').setAttribute('aria-pressed','false');
  engine.sendKey({key,...modifiers});
  engine.focus();
}
for(const node of document.querySelectorAll('[data-key]')) node.onclick=()=>pressKey(keys[node.dataset.key],node.dataset.key==='interrupt');
// Keep terminal focus when tapping accessory keys without reopening the IME.
for(const node of document.querySelectorAll('.keys button')) node.onpointerdown=e=>e.preventDefault();
$('font-down').onclick=()=>{fontSize=Math.max(9,fontSize-1);engine?.setFontSize(fontSize);};
$('font-up').onclick=()=>{fontSize=Math.min(26,fontSize+1);engine?.setFontSize(fontSize);};
$('copy').onclick=async()=>{
  const text=engine?.getSelection() || '';
  if(!text) {notice('Select terminal text first, then tap Copy.'); return;}
  try {if(window.RexNative) window.RexNative.copy(text); else await navigator.clipboard.writeText(text); notice('Selection copied.');} catch(error){fail(error);}
};
$('paste').onclick=async()=>{
  const epoch=generation;
  try {
    const text=window.RexNative?window.RexNative.paste():await navigator.clipboard.readText();
    if(!text) return;
    if(!confirm('Paste clipboard text into the remote terminal? Newlines may execute commands.')) return;
    const modes=await client.call('com.superlogical.terminal.modes',{session_id:view.session_id,block_id:blockId,args:{}});
    const bracketed=modes.modes?.some(m=>m.name==='bracketed_paste'&&m.set);
    if(epoch!==generation) {notice('The selected pane changed. Paste was cancelled.'); return;}
    sendInput(bracketed?'\x1b[200~'+text+'\x1b[201~':text,true);
  } catch(error){fail(error);}
};
let createKind='session';
function showName(kind) {createKind=kind; $('name-title').textContent=kind==='session'?'New session':kind==='window'?'New tab':'Split pane'; $('resource-name').value=kind==='split'?'Shell':''; $('working-dir').value=''; $('name-dialog').showModal();}
$('new-session').onclick=()=>showName('session');
$('new-window').onclick=()=>showName('window');
$('split').onclick=()=>showName('split');
$('cancel-name').onclick=()=> $('name-dialog').close();
$('name-form').onsubmit=async e=>{
  e.preventDefault();
  const submit=$('name-form').querySelector('[type=submit]'); submit.disabled=true;
  const name=$('resource-name').value.trim(), cwd=$('working-dir').value.trim();
  const layout={block:{flavor:'com.superlogical.terminal.shell',label:name,options:{...(cwd?{cwd}:{}),size:{columns:engine?.cols || 80,rows:engine?.rows || 24}}}};
  try {
    if(createKind==='session') {
      const result=await client.call('session.create',{label:name,initial_windows:[{window_label:'Terminal',layout}]});
      const listed=await client.call('session.list'); sessions=listed.sessions||[];
      await selectSession(result.session_id);
    } else {
      const result=await client.call(createKind==='window'?'session.new_window':'session.new_split',{
        session_id:view.session_id,layout,focus:false,...(createKind==='window'?{window_label:name}:{anchor_id:blockId,direction:'horizontal',side:'after'})});
      view=await client.call('session.view',{session_id:view.session_id});
      if(result.window_id) windowId=result.window_id;
      blockId='';
      render();
      await selectBlock(result.block_ids[0]);
    }
    $('name-dialog').close();
  } catch(error) {fail(error); $('name-dialog').close();}
  finally {submit.disabled=false;}
};
window.rexBack=()=>{
  for(const id of ['name-dialog','connect-dialog']) if($(id).open) {$(id).close();return true;}
  if(document.body.classList.contains('sidebar-open')) {document.body.classList.remove('sidebar-open');return true;}
  return false;
};
window.rexLifecycle=state=>{
  if(state==='pause' && !client.intentional) {suspended=true; client.disconnect(); stopTerminal(); status('offline','Paused — remote sessions keep running.');}
  else if(state==='resume'&&suspended) {suspended=false;client.connect(client.host);}
};
window.addEventListener('online',()=>{if(!client.intentional&&!client.ready) {clearTimeout(client.reconnect);client.open();}});
window.visualViewport?.addEventListener('resize',()=>engine?.fit());
render(); showConnection();
