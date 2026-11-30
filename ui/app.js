import { mdToHtml } from './md.js';

const $ = (id) => document.getElementById(id);
let ws = null;
let currentSession = null;
let streamEl = null;

const api = async (path, opts = {}) => {
  const res = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'content-type': 'application/json', ...opts.headers } });
  if (res.status === 401) { showSignIn(); throw new Error('unauthorized'); }
  return res.json();
};

function show(view) {
  for (const v of ['signin', 'home', 'chat']) $(v).hidden = v !== view;
}
function showSignIn() { show('signin'); }

const icon = (name) => `<svg class="ic"><use href="#${name}"/></svg>`;
const agentIcon = (s) => (s.source === 'link' ? 'i-laptop' : 'i-term');
const short = (t) => (t.length > 16 ? t.slice(0, 15) + '…' : t);
// agent statuses map onto the fleet's three buckets
const bucket = (st) => (st === 'waiting' || st === 'error' ? 'needs' : st === 'running' ? 'working' : 'recent');
const ACTIVITY = { subagent: '⚡ subagent running', workflow: '⚡ workflow running', artifact: '⚡ building artifact', browser: '🌐 browser running', server: '🖥 server running', shell: '🖥 shell running' };
const subline = (s) => {
  if (s.status === 'running' && ACTIVITY[s.activity]) return ACTIVITY[s.activity];
  if (s.status === 'waiting') return 'Needs your input';
  if (s.status === 'error') return 'Hit an error';
  if (s.status === 'running') return 'Working…';
  if (s.source === 'link') return s.deviceOnline ? 'On your laptop' : 'In the cloud';
  return 'Idle';
};

async function loadHome() {
  const sessions = await api('/api/sessions');

  // sync status: is a laptop daemon connected and streaming? if not, the view may be stale
  const pill = $('sync-pill');
  if (pill) {
    const online = sessions.some((s) => s.deviceOnline);
    pill.hidden = false;
    pill.className = 'sync ' + (online ? 'ok' : 'off');
    pill.textContent = online ? 'Synced' : 'Laptop offline';
  }

  const needs = sessions.filter((s) => bucket(s.status) === 'needs');
  const working = sessions.filter((s) => bucket(s.status) === 'working');
  const recent = sessions.filter((s) => bucket(s.status) === 'recent');

  const hour = new Date().getHours();
  const tod = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const parts = [];
  if (needs.length) parts.push(`<span class="amb">${needs.length} ${needs.length === 1 ? 'agent needs' : 'agents need'} you</span>`);
  if (working.length) parts.push(`${working.length} working`);
  $('hello').innerHTML = `${tod}.<br>${parts.length ? parts.join(', ') + '.' : 'Nothing running right now.'}`;

  // rail
  const rail = $('rail');
  rail.textContent = '';
  for (const s of sessions.slice(0, 12)) {
    const a = document.createElement('button');
    a.className = 'a';
    a.innerHTML = `<span class="ring ${s.status}"><span class="in">${icon(agentIcon(s))}</span></span><span class="lb">${esc(short(s.title))}</span>`;
    a.onclick = () => openSession(s);
    rail.append(a);
  }
  const nw = document.createElement('button');
  nw.className = 'a new';
  nw.innerHTML = `<span class="ring"><span class="in">${icon('i-plus')}</span></span><span class="lb">New</span>`;
  nw.onclick = () => $('ask-input').focus();
  rail.append(nw);

  // groups
  const g = $('groups');
  g.textContent = '';
  if (!sessions.length) {
    g.innerHTML = `<div class="empty">No agents yet.<br>Hand Butler a task below to start one.</div>`;
    return;
  }
  const group = (label, list, action) => {
    if (!list.length) return;
    const h = document.createElement('div');
    h.className = 'group-h';
    h.innerHTML = `${label} <span class="c">${list.length}</span>`;
    g.append(h);
    for (const s of list) {
      const card = document.createElement('button');
      card.className = 'card' + (action ? ' action' : '');
      card.innerHTML = `<span class="ag">${icon(agentIcon(s))}</span><div class="b"><div class="t">${esc(s.title)}</div><div class="q">${esc(subline(s))}</div></div><span class="dot ${s.status}" style="margin-top:5px"></span>`;
      card.onclick = () => openSession(s);
      g.append(card);
    }
  };
  group('Working', working);
  group('Needs you', needs, true);
  group('Done', recent);
}

$('ask-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('ask-input').value.trim();
  if (!text) return;
  $('ask-input').value = '';
  const title = text.length > 48 ? text.slice(0, 47) + '…' : text;
  const s = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title }) });
  s.pendingPrompt = text; // sent once the socket is open
  openSession(s);
});

function setStatus(status) {
  const sub = $('chat-sub');
  const agent = currentSession?.source === 'link' ? 'Linked · ' : '';
  sub.innerHTML = `${agent}<span class="st-${status}">${status}</span>`;
}

function openSession(s) {
  currentSession = s;
  show('chat');
  $('chat-title').textContent = s.title;
  $('chat-icon').innerHTML = icon(agentIcon(s));
  setStatus(s.status);
  $('messages').textContent = '';
  streamEl = null;
  ws?.close();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/${s.id}`);
  ws.onopen = () => {
    if (s.pendingPrompt) { ws.send(JSON.stringify({ kind: 'prompt', text: s.pendingPrompt })); s.pendingPrompt = null; }
  };
  ws.onmessage = (e) => handle(JSON.parse(e.data));
  ws.onclose = () => { if (!$('chat').hidden) setStatus('offline'); };
}

$('back').addEventListener('click', () => {
  ws?.close();
  ws = null;
  currentSession = null;
  show('home');
  loadHome();
});

$('to-settings').addEventListener('click', async () => {
  // account: sign out (member/owner settings screen is a follow-on)
  try { await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch {}
  showSignIn();
});

function handle(m) {
  if (m.kind === 'replay') {
    setStatus(m.session.status);
    for (const msg of m.messages) renderMessage(msg);
    if (m.session.status === 'running') showThinking();
    scroll();
  } else if (m.kind === 'message') {
    endStream();
    hideThinking();
    renderMessage(m.message);
    if (m.message.kind === 'tool') showThinking(); // a tool ran; the agent keeps working after it
    scroll();
  } else if (m.kind === 'chunk') {
    hideThinking();
    if (!streamEl) { streamEl = agentBubble(); $('messages').append(streamEl); }
    streamEl.querySelector('.txt').textContent += m.text;
    scroll();
  } else if (m.kind === 'status') {
    setStatus(m.status);
    if (m.status === 'running') showThinking(); else hideThinking();
  } else if (m.kind === 'error') {
    hideThinking();
    const el = document.createElement('div');
    el.className = 'msg system';
    el.textContent = m.error === 'busy' ? 'Agent is busy — wait for the current turn to finish.' : m.error;
    $('messages').append(el);
    scroll();
  }
}

function endStream() { streamEl?.remove(); streamEl = null; }

// a live "something is happening" bubble with rotating gerunds, like Claude's own harness
const GERUNDS = ['Thinking', 'Pondering', 'Working', 'Noodling', 'Computing', 'Conjuring', 'Ruminating', 'Scheming', 'Tinkering', 'Cooking'];
let thinkingEl = null, thinkTimer = null;
function showThinking() {
  if (thinkingEl) return;
  thinkingEl = document.createElement('div');
  thinkingEl.className = 'msg agent thinking';
  thinkingEl.innerHTML = `<span class="mk mk-chat">${icon('i-butler')}</span><span class="txt"></span>`;
  const txt = thinkingEl.querySelector('.txt');
  const roll = () => { txt.textContent = GERUNDS[Math.floor(Math.random() * GERUNDS.length)] + '…'; };
  roll();
  thinkTimer = setInterval(roll, 2600);
  $('messages').append(thinkingEl);
  scroll();
}
function hideThinking() { clearInterval(thinkTimer); thinkTimer = null; thinkingEl?.remove(); thinkingEl = null; }

function agentBubble() {
  const el = document.createElement('div');
  el.className = 'msg agent';
  el.innerHTML = `<span class="mk mk-chat">${icon('i-butler')}</span><span class="txt"></span>`;
  return el;
}

// append, or replace an earlier node with the same uuid (so a tool-result patch updates in place)
function put(msg, el) {
  if (msg.uuid) {
    el.dataset.uuid = msg.uuid;
    const old = $('messages').querySelector(`[data-uuid="${CSS.escape(msg.uuid)}"]`);
    if (old) { old.replaceWith(el); return; }
  }
  $('messages').append(el);
}
const STATUS_WORD = { running: 'running…', background: '● running in background', done: 'done', error: 'failed' };

function renderMessage(msg) {
  let c;
  try { c = JSON.parse(msg.content); } catch { c = {}; }
  if (msg.kind === 'tool') {
    const el = document.createElement('div');
    el.className = 'msg toolblock' + (c.status === 'error' ? ' err' : '');
    const head = document.createElement('div');
    head.className = 'tb-head';
    head.textContent = `⏺ ${c.title ?? 'tool'}`;
    el.append(head);
    const res = document.createElement('div');
    res.className = 'tb-res';
    res.textContent = `⎿ ${c.result || STATUS_WORD[c.status] || 'running…'}`;
    el.append(res);
    return put(msg, el);
  }
  if (msg.kind === 'thinking') {
    const el = document.createElement('details');
    el.className = 'msg think';
    el.innerHTML = '<summary>💭 Thinking</summary><div class="tk"></div>';
    el.querySelector('.tk').textContent = c.text ?? '';
    return put(msg, el);
  }
  if (msg.kind === 'permission') {
    const el = document.createElement('div');
    el.className = 'msg permission';
    const q = document.createElement('div');
    q.className = 'q';
    q.textContent = c.title ?? 'Permission requested';
    const actions = document.createElement('div');
    actions.className = 'perm-actions';
    const opts = c.options?.length ? c.options : [{ optionId: 'allow', name: 'Approve' }];
    opts.forEach((opt, i) => {
      const b = document.createElement('button');
      if (i > 0) b.className = 'secondary';
      b.textContent = opt.name ?? opt.optionId;
      b.onclick = () => { ws?.send(JSON.stringify({ kind: 'permission', requestId: c.requestId, optionId: opt.optionId })); actions.remove(); };
      actions.append(b);
    });
    el.append(q, actions);
    return put(msg, el);
  }
  if (msg.kind === 'note') {
    const el = document.createElement('div');
    el.className = 'msg note';
    el.textContent = c.text ?? '';
    return put(msg, el);
  }
  if (msg.kind === 'error' || msg.role === 'system') {
    const el = document.createElement('div');
    el.className = 'msg system';
    el.textContent = c.text ?? '';
    return put(msg, el);
  }
  if (msg.role === 'user') {
    const el = document.createElement('div');
    el.className = 'msg user';
    el.textContent = c.text ?? '';
    return put(msg, el);
  }
  const el = agentBubble();
  el.querySelector('.txt').innerHTML = mdToHtml(c.text ?? ''); // render Markdown like Claude/ChatGPT
  put(msg, el);
}

function scroll() { const m = $('messages'); m.scrollTop = m.scrollHeight; }

$('send-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('input').value.trim();
  if (!text || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ kind: 'prompt', text }));
  $('input').value = '';
  showThinking(); // show activity the instant the prompt goes, before the agent replies
});

function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }

// tap the chat title to name the session; the name sticks (sync won't overwrite it)
$('chat-title').style.cursor = 'pointer';
$('chat-title').title = 'Tap to rename';
$('chat-title').addEventListener('click', async () => {
  if (!currentSession) return;
  const name = prompt('Name this session', currentSession.title);
  if (name == null || !name.trim()) return;
  try {
    const s = await api(`/api/sessions/${currentSession.id}/rename`, { method: 'POST', body: JSON.stringify({ title: name.trim() }) });
    currentSession = s;
    $('chat-title').textContent = s.title;
  } catch {}
});

// boot: show home (falls back to sign-in on 401)
show('home');
loadHome().catch(() => {});
// keep the fleet live: re-poll so newly-synced agents appear without a manual refresh
let refreshing = false;
setInterval(async () => {
  if (refreshing) return;
  refreshing = true;
  try { await loadHome(); } catch {} finally { refreshing = false; }
}, 5000);
