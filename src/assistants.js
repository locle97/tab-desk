// Assistants in the side panel. Each open tab group is an assistant that watches its tabs:
// - Inbox: alerts from every assistant (needs you first), each with Review, Ask and Snooze/Dismiss.
//   The background makes the alerts from summary and status changes (see background.js).
// - Assistants: one row per group, with what needs you.
// - Chat: ask an assistant about its tabs. It opens with a digest of what changed, made without a
//   model; questions go to the AI engine picked in Settings, with the tabs' summaries as context.
// - Tabs: the tabs an assistant watches, opened on demand.
// The classic dashboard of group cards is one click away (and remembered).

import * as AI from './lib/ai.js';
import { CLOUDS, effectiveStatus, groupKey, insightKey, renderSummary, STATUSES } from './lib/ai-core.js';
import {
  ALERTS_KEY, SEEN_KEY, CHATS_KEY, ASSISTANT_SETTINGS_KEY, DEFAULT_ASSISTANT_SETTINGS, KINDS,
  openAlerts, needsYou, inboxOrder, digest, chatPrompt, linkCitations, citeLabels, tabsForPrompt, trimChat, ago,
} from './lib/assistant-core.js';

const MODE_KEY = 'tabdesk.panelMode';
const IC = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
  open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>',
  cards: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
  bellOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.7 3A6 6 0 0 1 18 8c0 2.7.5 4.6 1.1 6M17 17H3s3-2 3-9c0-.8.2-1.6.4-2.3"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg>',
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>',
};
const KIND_COLOR = { action: 'var(--g-red)', update: 'var(--g-blue)', done: 'var(--g-green)' };
const STATUS_COLOR = { action: 'var(--g-red)', working: 'var(--g-blue)', idle: 'var(--g-green)', info: 'var(--g-grey)' };
const SUGGEST = ["What's new?", 'What needs me?', 'Summarize everything', 'What can I close?'];

let ctx = null;
let alerts = [], seen = {}, chats = {}, settings = { ...DEFAULT_ASSISTANT_SETTINGS };
let view = { name: 'home', seg: 'inbox' };
let mode = (() => { try { return localStorage.getItem(MODE_KEY) || 'assistants'; } catch { return 'assistants'; } })();
const running = new Map(); // group key → { ctrl, text }
const openedSeen = new Map(); // group key → when you last looked, before this visit
let draft = '';
let check = null;     // the running Check all: { done, total, stop }
let lastCheck = null; // the last finished one: { at, ...result }
const LAST_CHECK_KEY = 'assistantLastCheck';

const esc = s => ctx.esc(s);
const cvar = c => `var(--g-${c || 'grey'})`;
const urlOf = t => t.url || t.pendingUrl || '';
const groups = () => ctx.getModel().groups;
const groupOf = id => groups().find(g => g.id === id) || null;
const keyOf = g => groupKey(g.name);
const timeOf = at => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const whenOf = at => (Date.now() - at < 20 * 3600 * 1000 ? timeOf(at) : new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' }));

export const active = () => mode === 'assistants';
export function setMode(m) {
  mode = m;
  try { localStorage.setItem(MODE_KEY, m); } catch {}
  ctx.renderMain();
}

export async function initAssistants(c) {
  ctx = c;
  const r = await chrome.storage.local.get([ALERTS_KEY, SEEN_KEY, CHATS_KEY, ASSISTANT_SETTINGS_KEY, LAST_CHECK_KEY]);
  lastCheck = r[LAST_CHECK_KEY] || null;
  alerts = r[ALERTS_KEY] || [];
  seen = r[SEEN_KEY] || {};
  chats = r[CHATS_KEY] || {};
  settings = { ...DEFAULT_ASSISTANT_SETTINGS, ...(r[ASSISTANT_SETTINGS_KEY] || {}) };
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    let changed = false;
    if (ALERTS_KEY in ch) { alerts = ch[ALERTS_KEY].newValue || []; changed = true; }
    if (SEEN_KEY in ch) seen = ch[SEEN_KEY].newValue || {};
    if (CHATS_KEY in ch && !running.size) { chats = ch[CHATS_KEY].newValue || {}; changed = true; }
    if (ASSISTANT_SETTINGS_KEY in ch) { settings = { ...DEFAULT_ASSISTANT_SETTINGS, ...(ch[ASSISTANT_SETTINGS_KEY].newValue || {}) }; changed = true; }
    if (changed && active()) ctx.renderMain();
  });
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  document.addEventListener('input', e => { if (e.target.id === 'asInput') { draft = e.target.value; grow(e.target); } });
  document.addEventListener('submit', onSubmit);
}

/* ---------- render ---------- */

/** Draw the assistants view into the panel's main area. Keeps what you are typing and the scroll position. */
export function renderInto(main) {
  const msgs = main.querySelector('.as-msgs');
  const keepScroll = msgs && msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight > 40 ? msgs.scrollTop : null;
  const scroller = main.querySelector('.as-scroll');
  const listScroll = scroller ? scroller.scrollTop : 0;
  const hadFocus = document.activeElement?.id === 'asInput';
  if ((view.name === 'chat' || view.name === 'tabs') && !groupOf(view.gid)) view = { name: 'home', seg: 'agents' };
  main.classList.add('as-mode');
  main.innerHTML = view.name === 'chat' ? chatView(groupOf(view.gid)) : view.name === 'tabs' ? tabsView(groupOf(view.gid)) : homeView();
  const m = main.querySelector('.as-msgs');
  if (m) m.scrollTop = keepScroll ?? m.scrollHeight;
  const s = main.querySelector('.as-scroll');
  if (s && view.name === 'home') s.scrollTop = listScroll;
  const input = main.querySelector('#asInput');
  if (input) { input.value = draft; grow(input); if (hadFocus) input.focus(); }
}
/** Leave assistants mode cleanly (the classic dashboard draws into the same element). */
export function leave(main) { main.classList.remove('as-mode'); }

function header(inner) { return `<div class="as-head">${inner}</div>`; }
const brand = '<span class="brand-mark" aria-hidden="true"><i style="background:var(--g-blue)"></i><i style="background:var(--g-purple)"></i><i style="background:var(--g-green)"></i><i style="background:var(--g-orange)"></i></span>';

function homeView() {
  const list = alerts;
  const need = needsYou(list);
  const open = inboxOrder(openAlerts(list));
  const gs = groups();
  const seg = view.seg;
  const tabs = gs.reduce((n, g) => n + g.tabs.length, 0);
  let body = '';
  if (seg === 'inbox') {
    const needItems = open.filter(a => a.kind === 'action');
    const rest = open.filter(a => a.kind !== 'action');
    body += `<div class="as-sec">Needs you<span class="as-line"></span></div>`;
    body += needItems.length ? `<div class="as-alerts">${needItems.map(a => alertCard(a)).join('')}</div>`
      : `<div class="as-empty"><b>Nothing needs you</b>${aiHint() || 'Your assistants tell you here, and with a Chrome notification, when a tab needs you.'}</div>`;
    if (rest.length) body += `<div class="as-sec">Updates<span class="as-line"></span><button class="btn sm ghost" type="button" data-as="clear-updates">Clear</button></div><div class="as-alerts">${rest.map(a => alertCard(a)).join('')}</div>`;
    const handled = list.filter(a => a.state !== 'open' && a.state !== 'snoozed' && Date.now() - (a.doneAt || a.at) < 20 * 3600 * 1000).slice(0, 5);
    if (handled.length) body += `<div class="as-sec">Handled today<span class="as-line"></span></div>` +
      handled.map(a => `<div class="as-done"><span class="dot" style="--c:${cvar(a.groupColor)}"></span><s>${esc(a.head)}</s><span>${a.state === 'auto' ? 'No longer needs you' : a.state === 'reviewed' ? 'Reviewed' : 'Dismissed'}</span></div>`).join('');
  } else {
    body += gs.length ? `<div class="as-agents">${gs.map(agentRow).join('')}</div>`
      : `<div class="as-empty"><b>No assistants yet</b>Each tab group is an assistant. Group some tabs in Chrome and they show up here.</div>`;
    body += `<p class="as-note">Every tab group is an assistant. To add one, group tabs in Chrome. Ungrouped tabs aren’t watched.</p>`;
  }
  return `<div class="as-screen">
    ${header(`${brand}<span class="as-grow"><span class="as-title">Tab Desk</span> <span class="as-sub">${gs.length} assistant${gs.length === 1 ? '' : 's'} · ${tabs} tab${tabs === 1 ? '' : 's'}</span></span>
      <button class="icon-btn" type="button" data-as="notify" title="${settings.notify ? 'Chrome notifications are on for things that need you. Click to turn them off.' : 'Chrome notifications are off. Click to turn them on.'}" aria-pressed="${settings.notify}" aria-label="Chrome notifications">${settings.notify ? IC.bell : IC.bellOff}</button>
      <button class="icon-btn" type="button" data-as="classic" title="Group cards (the classic view)" aria-label="Group cards">${IC.cards}</button>
      <button class="icon-btn" type="button" data-as="full" title="Open the full Tab Desk page" aria-label="Full dashboard">${IC.expand}</button>
      <button class="icon-btn" type="button" data-as="settings" title="Settings: AI engine, summaries and instructions" aria-label="Settings">${IC.gear}</button>`)}
    <div class="as-seg" role="tablist">
      <button role="tab" type="button" aria-selected="${seg === 'inbox'}" data-as="seg" data-seg="inbox">Inbox ${need.length ? `<span class="as-pill">${need.length}</span>` : ''}</button>
      <button role="tab" type="button" aria-selected="${seg === 'agents'}" data-as="seg" data-seg="agents">Assistants <span class="as-pill quiet">${gs.length}</span></button>
    </div>
    ${checkBar(gs)}
    <div class="as-scroll">${body}</div>
  </div>`;
}

/** Check all: one button that checks every group's tabs, its progress, and what the last check found. */
function checkBar(gs) {
  if (check) {
    const pct = check.total ? Math.round((check.done / check.total) * 100) : 0;
    return `<div class="as-check running" role="status">
      <div class="as-check-row"><span class="as-check-text">Checking ${check.done} of ${check.total} tab${check.total === 1 ? '' : 's'} in ${gs.length} group${gs.length === 1 ? '' : 's'}…</span>
        <button class="btn sm ghost" type="button" data-as="check-stop">Stop</button></div>
      <div class="as-progress"><i style="width:${pct}%"></i></div>
    </div>`;
  }
  const tabs = gs.reduce((n, g) => n + g.tabs.length, 0);
  return `<div class="as-check">
    <div class="as-check-row"><span class="as-check-text">${lastCheck ? checkResult(lastCheck) : 'Check every group now instead of waiting for the next refresh.'}</span>
      <button class="btn sm" type="button" data-as="check-all" ${gs.length && ctx.aiState().settings.enabled ? '' : 'disabled'} title="Read every tab in every group and summarize the ones that changed. Unchanged pages make no AI call.">${IC.refresh}Check all ${tabs}</button></div>
  </div>`;
}
function checkResult(r) {
  const when = Date.now() - r.at < 60000 ? 'just now' : `${ago(Date.now() - r.at)} ago`;
  const bits = [`${r.changed} changed`];
  if (r.needYou) bits.push(`${r.needYou} need${r.needYou === 1 ? 's' : ''} you`);
  if (r.failed) bits.push(`${r.failed} failed`);
  let t = `${r.stopped ? 'Stopped after checking' : 'Checked'} ${r.done} tab${r.done === 1 ? '' : 's'} ${when}: ${bits.join(', ')}.`;
  if (r.skipped) t += ` Skipped ${r.skipped} page${r.skipped === 1 ? '' : 's'} Tab Desk can’t read (like chrome:// pages).`;
  return esc(t);
}

function startCheck() {
  if (check) return;
  let paint = 0;
  const repaint = () => { if (!paint) paint = requestAnimationFrame(() => { paint = 0; if (active()) ctx.renderMain(); }); };
  const job = ctx.checkAll({
    onStart: r => { check = { ...r, stop: () => job.stop() }; repaint(); },
    onProgress: r => { if (check) { check.done = r.done; check.total = r.total; repaint(); } },
  });
  job.promise.then(r => {
    check = null;
    if (r) {
      lastCheck = { at: Date.now(), ...r };
      chrome.storage.local.set({ [LAST_CHECK_KEY]: lastCheck }).catch(() => {});
      ctx.toast(r.needYou ? `${r.needYou} need${r.needYou === 1 ? 's' : ''} you. See the Inbox.` : r.changed ? `${r.changed} tab${r.changed === 1 ? '' : 's'} changed. Nothing needs you.` : 'Nothing changed.');
    }
    if (active()) ctx.renderMain();
  });
}

/** A line under an empty Inbox when the AI that makes alerts isn't running. */
function aiHint() {
  const s = ctx.aiState();
  if (!s.settings.enabled) return 'AI summaries are off, so nothing is being watched. Turn them on in Settings.';
  if (!s.access) return 'Tab Desk can only watch tabs it may read. Allow page access in Settings to get alerts.';
  return '';
}

function alertCard(a) {
  const g = groups().find(x => keyOf(x) === groupKey(a.group));
  return `<article class="as-alert" style="--k:${KIND_COLOR[a.kind]}">
    <div class="as-top"><span class="as-who"><span class="dot" style="--c:${cvar(g?.color || a.groupColor)}"></span>${esc(a.group)}</span><span class="as-kind">${KINDS[a.kind].label}</span><span class="as-time">${whenOf(a.at)}</span></div>
    <div class="as-alert-head">${esc(a.head)}</div>
    ${a.detail ? `<div class="as-detail">${esc(a.detail)}</div>` : ''}
    <div class="as-acts">
      <button class="btn sm primary" type="button" data-as="review" data-id="${esc(a.id)}">${IC.open}Review</button>
      ${g ? `<button class="btn sm" type="button" data-as="ask" data-id="${esc(a.id)}">Ask</button>` : ''}
      <button class="btn sm ghost" type="button" data-as="${a.kind === 'action' ? 'snooze' : 'dismiss'}" data-id="${esc(a.id)}">${a.kind === 'action' ? 'Snooze 1 h' : 'Dismiss'}</button>
    </div>
  </article>`;
}

function agentRow(g) {
  const k = keyOf(g);
  const open = inboxOrder(openAlerts(alerts, g.name));
  const need = open.filter(a => a.kind === 'action').length;
  const statuses = g.tabs.map(t => effectiveStatus(AI.tabInsight(urlOf(t))));
  const working = statuses.filter(s => s === 'working').length;
  const st = need ? `${need} need${need === 1 ? 's' : ''} you · ${open[0].head}`
    : open.length ? open[0].head
    : working ? `${working} running, nothing needs you` : 'All quiet';
  const last = chats[k]?.at(-1);
  return `<button class="as-agent" type="button" data-as="chat" data-gid="${g.id}">
    <span class="as-av" style="--c:${cvar(g.color)}">${esc((g.name[0] || '?').toUpperCase())}</span>
    <span class="as-agent-body"><span class="as-name">${esc(g.name)}</span><span class="as-st">${esc(st)}</span>
      <span class="as-meta">Watching ${g.tabs.length} tab${g.tabs.length === 1 ? '' : 's'}${last ? ` · last chat ${whenOf(last.at)}` : ''}</span></span>
    ${open.length ? `<span class="as-pill${need ? '' : ' quiet'}">${open.length}</span>` : '<span></span>'}
  </button>`;
}

function bars(g) {
  return g.tabs.slice(0, 8).map(t => `<i style="--k:${STATUS_COLOR[effectiveStatus(AI.tabInsight(urlOf(t)))] || 'var(--line)'}"></i>`).join('');
}

function chatView(g) {
  const k = keyOf(g);
  const msgs = chats[k] || [];
  const run = running.get(k);
  const d = digest(alerts, g.name);
  const since = openedSeen.get(k);
  const need = d.need;
  let h = '';
  h += `<div class="as-m bot">${av(g)}<div class="as-b">${digestHtml(g, d, since)}</div></div>`;
  for (const m of msgs) h += msgHtml(g, m);
  if (run) h += `<div class="as-m bot" data-live>${av(g)}<div class="as-b">${run.text ? answerHtml(run.text, run.cites) : '<span class="as-typing"><i></i><i></i><i></i></span>'}</div></div>`;
  return `<div class="as-screen">
    ${header(`<button class="icon-btn" type="button" data-as="home" aria-label="Back to assistants">${IC.back}</button>
      ${av(g, 'as-av-lg')}
      <span class="as-grow"><span class="as-title">${esc(g.name)}</span><span class="as-sub">${need ? `${need} need${need === 1 ? 's' : ''} you · ` : ''}${engineName()}</span></span>
      <button class="as-watch" type="button" data-as="tabs" data-gid="${g.id}" title="Show the tabs this assistant watches"><span class="as-bars">${bars(g)}</span>${g.tabs.length} tab${g.tabs.length === 1 ? '' : 's'}</button>`)}
    <div class="as-msgs" aria-live="polite">${h}</div>
    <div class="as-suggest">${SUGGEST.map(s => `<button type="button" data-as="say" data-say="${esc(s)}" ${run ? 'disabled' : ''}>${esc(s)}</button>`).join('')}</div>
    <form class="as-composer" id="asComposer">
      <textarea id="asInput" rows="1" placeholder="Ask ${esc(g.name)}…" aria-label="Message to ${esc(g.name)}"></textarea>
      ${run ? `<button class="as-send" type="button" data-as="stop" aria-label="Stop" title="Stop">${IC.stop}</button>` : `<button class="as-send" type="submit" aria-label="Send" title="Send (Enter)">${IC.send}</button>`}
    </form>
  </div>`;
}
const av = (g, cls = '') => `<span class="as-av ${cls}" style="--c:${cvar(g.color)}" aria-hidden="true">${esc((g.name[0] || '?').toUpperCase())}</span>`;

function engineName() {
  const s = ctx.aiState();
  if (!s.settings.enabled) return 'AI is off';
  if (s.settings.engine === 'local' || (s.settings.engine === 'auto' && !s.hasKey)) return 'On-device';
  return CLOUDS[s.settings.cloud]?.name || 'Cloud';
}

function digestHtml(g, d, since) {
  if (!d.count) {
    const working = g.tabs.filter(t => effectiveStatus(AI.tabInsight(urlOf(t))) === 'working').length;
    return `<p>Nothing new${since ? ` since you looked ${ago(Date.now() - since)} ago` : ''}. I’m watching ${g.tabs.length} tab${g.tabs.length === 1 ? '' : 's'}${working ? `, and ${working} ${working === 1 ? 'is' : 'are'} still running` : ''}. Ask me anything about them.</p>`;
  }
  return `<p>${since ? `Since you looked ${ago(Date.now() - since)} ago, ` : ''}${d.count} thing${d.count === 1 ? '' : 's'} changed${d.need ? `, and ${d.need} need${d.need === 1 ? 's' : ''} you` : ''}:</p>
    <div class="as-digest">${d.items.map(a => `<div class="as-ditem" style="--k:${KIND_COLOR[a.kind]}"><span class="as-s"></span><span class="as-dbody"><span class="as-dt">${esc(a.head)}</span>${a.detail ? `<span class="as-dd">${esc(a.detail)}</span>` : ''}</span><button class="as-link" type="button" data-as="review" data-id="${esc(a.id)}">Review</button></div>`).join('')}</div>`;
}

function msgHtml(g, m) {
  if (m.role === 'user') return `<div class="as-m user"><div class="as-b">${esc(m.text)}</div><div class="as-ts">${whenOf(m.at)}</div></div>`;
  if (m.consent) {
    const name = CLOUDS[ctx.aiState().settings.cloud]?.name || 'the cloud';
    return `<div class="as-m bot">${av(g)}<div class="as-b"><p>To answer, I send this group’s tab titles, addresses and summaries to ${esc(name)}. You’ll only be asked once.</p>
      <div class="as-row"><button class="btn sm primary" type="button" data-as="consent">Send to ${esc(name)}</button><button class="btn sm ghost" type="button" data-as="settings">Settings</button></div></div></div>`;
  }
  return `<div class="as-m bot${m.error ? ' err' : ''}">${av(g)}<div class="as-b">${m.error ? `<p>${esc(m.text)}</p>` : answerHtml(m.text, m.cites || citesFor(g))}</div><div class="as-ts">${whenOf(m.at)}${m.stopped ? ' · stopped' : ''}</div></div>`;
}
const citesFor = g => citeLabels(g.tabs.map(t => ({ title: t.title, url: urlOf(t) })), ctx.siteName);
const answerHtml = (text, cites) => linkCitations(renderSummary(text), cites);

function tabsView(g) {
  const f = view.filter || 'all';
  const st = t => effectiveStatus(AI.tabInsight(urlOf(t)));
  const list = g.tabs.filter(t => f === 'all' || st(t) === f);
  const count = s => g.tabs.filter(t => st(t) === s).length;
  const chip = (k, label, n) => `<button class="as-chip" type="button" data-as="filter" data-f="${k}" aria-pressed="${f === k}">${label} ${n}</button>`;
  return `<div class="as-screen">
    ${header(`<button class="icon-btn" type="button" data-as="chat" data-gid="${g.id}" aria-label="Back to chat">${IC.back}</button>
      <span class="as-grow"><span class="as-title">${esc(g.name)}</span> <span class="as-sub">${g.tabs.length} watched tab${g.tabs.length === 1 ? '' : 's'}</span></span>`)}
    <div class="as-filters">${chip('all', 'All', g.tabs.length)}${chip('action', 'Needs you', count('action'))}${chip('working', 'Working', count('working'))}${chip('idle', 'Idle', count('idle'))}</div>
    <div class="as-scroll">
      <p class="as-note">The assistant reads these tabs each time they’re summarized. Add a tab by moving it into the “${esc(g.name)}” group in Chrome.</p>
      ${list.length ? `<ul class="as-tabs">${list.map(t => {
        const s = st(t), ins = AI.tabInsight(urlOf(t));
        return `<li><button class="as-tab" type="button" data-as="open-tab" data-tid="${t.id}" style="--k:${STATUS_COLOR[s] || 'var(--line)'}">
          <span class="as-stripe"></span>${ctx.fav(urlOf(t))}
          <span class="as-tab-body"><span class="as-tt">${esc(t.title || urlOf(t))}</span><span class="as-tn">${esc(ins?.summary || ctx.siteName(urlOf(t)))}</span></span>
          ${s ? `<span class="as-stat">${esc(STATUSES[s].label)}</span>` : ''}
        </button></li>`; }).join('')}</ul>` : '<div class="as-empty"><b>No tabs here</b>Nothing matches this filter.</div>'}
      <div class="as-tab-foot"><button class="btn sm" type="button" data-as="focus-group" data-gid="${g.id}">Switch to this group in Chrome</button></div>
    </div>
  </div>`;
}

/* ---------- actions ---------- */

function show(v) {
  view = v;
  if (v.name === 'chat') markSeen(groupOf(v.gid));
  ctx.renderMain();
}
function markSeen(g) {
  if (!g) return;
  const k = keyOf(g);
  if (!openedSeen.has(k)) openedSeen.set(k, seen[k] || 0);
  seen = { ...seen, [k]: Date.now() };
  chrome.storage.local.set({ [SEEN_KEY]: seen }).catch(() => {});
}
const sendAlert = (id, how) => chrome.runtime.sendMessage({ type: 'assistant-alert', id, how }).catch(e => ctx.toast(String(e?.message || e)));

function onClick(e) {
  const el = e.target.closest('[data-as]');
  if (!el || !active() || !el.closest('#main')) return;
  const a = el.dataset.as;
  const g = el.dataset.gid ? groupOf(+el.dataset.gid) : view.gid != null ? groupOf(view.gid) : null;
  const alert = el.dataset.id ? alerts.find(x => x.id === el.dataset.id) : null;
  switch (a) {
    case 'seg': view = { name: 'home', seg: el.dataset.seg }; ctx.renderMain(); break;
    case 'home': show({ name: 'home', seg: 'agents' }); break;
    case 'chat': if (g) show({ name: 'chat', gid: g.id }); break;
    case 'tabs': if (g) show({ name: 'tabs', gid: g.id, filter: 'all' }); break;
    case 'filter': view = { ...view, filter: el.dataset.f }; ctx.renderMain(); break;
    case 'classic': setMode('tabs'); break;
    case 'full': ctx.openFullPage(); break;
    case 'settings': ctx.openSettings(); break;
    case 'check-all': startCheck(); break;
    case 'check-stop': check?.stop(); break;
    case 'notify': {
      settings = { ...settings, notify: !settings.notify };
      chrome.storage.local.set({ [ASSISTANT_SETTINGS_KEY]: settings });
      ctx.toast(settings.notify ? 'Chrome notifications on for things that need you' : 'Chrome notifications off. Alerts still show in the Inbox.');
      ctx.renderMain();
      break; }
    case 'review': if (alert) sendAlert(alert.id, 'reviewed'); break;
    case 'snooze': if (alert) { sendAlert(alert.id, 'snoozed'); ctx.toast('Snoozed for 1 hour'); } break;
    case 'dismiss': if (alert) sendAlert(alert.id, 'dismissed'); break;
    case 'clear-updates': openAlerts(alerts).filter(x => x.kind !== 'action').forEach(x => sendAlert(x.id, 'dismissed')); break;
    case 'ask': {
      const ag = alert && groups().find(x => keyOf(x) === groupKey(alert.group));
      if (!ag) break;
      show({ name: 'chat', gid: ag.id });
      ask(ag, `Tell me more about this: ${alert.head}`);
      break; }
    case 'say': if (g) ask(g, el.dataset.say); break;
    case 'stop': if (g) running.get(keyOf(g))?.ctrl.abort(); break;
    case 'consent': {
      if (!g) break;
      AI.giveCloudConsent().then(() => {
        const k = keyOf(g);
        const list = (chats[k] || []).filter(m => !m.consent);
        const lastQ = [...list].reverse().find(m => m.role === 'user');
        chats = { ...chats, [k]: list };
        if (lastQ) { chats[k] = list.filter(m => m !== lastQ); ask(g, lastQ.text); } else ctx.renderMain();
      });
      break; }
    case 'cite': {
      // Cited by address, so it still works after the group's tabs moved; reopen the page if it was closed.
      const url = el.dataset.url;
      const t = groups().flatMap(x => x.tabs).find(x => insightKey(urlOf(x)) === insightKey(url));
      if (t) ctx.activateTab(t); else if (/^https?:/.test(url)) chrome.tabs.create({ url });
      break; }
    case 'open-tab': {
      const t = g?.tabs.find(x => x.id === +el.dataset.tid);
      if (t) ctx.activateTab(t);
      break; }
    case 'focus-group': if (g) ctx.focusGroup(g); break;
  }
}

function onKey(e) {
  if (e.target.id !== 'asInput') return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.target.form.requestSubmit(); }
}
function onSubmit(e) {
  if (e.target.id !== 'asComposer') return;
  e.preventDefault();
  const g = groupOf(view.gid);
  const text = draft.trim();
  if (!g || !text || running.has(keyOf(g))) return;
  draft = '';
  ask(g, text);
}
function grow(ta) { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`; }

function saveChats() { chrome.storage.local.set({ [CHATS_KEY]: chats }).catch(() => {}); }
function pushMsg(k, m) { chats = { ...chats, [k]: trimChat([...(chats[k] || []), m]) }; }

/** Ask an assistant a question and stream its answer into the chat. */
async function ask(g, question) {
  const k = keyOf(g);
  if (running.has(k)) return;
  const history = (chats[k] || []).filter(m => !m.error && !m.consent).map(m => ({ role: m.role, text: m.text }));
  pushMsg(k, { role: 'user', text: question, at: Date.now() });
  const ctrl = new AbortController();
  const run = { ctrl, text: '' };
  running.set(k, run);
  ctx.renderMain();
  const tabs = tabsForPrompt(g.tabs, url => AI.tabInsight(url));
  run.cites = citeLabels(tabs, ctx.siteName);
  const prompt = chatPrompt({ name: g.name, tabs, alerts: openAlerts(alerts, g.name), history, question, lang: navigator.language?.slice(0, 2) || 'en', seenAt: openedSeen.get(k) || 0 });
  let paint = 0;
  try {
    const out = await AI.askAssistant(prompt, {
      signal: ctrl.signal, group: g.name,
      onChunk: so => {
        run.text = so;
        if (paint) return;
        paint = requestAnimationFrame(() => { paint = 0; paintLive(g, run.text); });
      },
    });
    pushMsg(k, { role: 'assistant', text: String(out || run.text).trim() || '(no answer)', at: Date.now(), cites: run.cites });
  } catch (err) {
    if (err?.name === 'AbortError') pushMsg(k, { role: 'assistant', text: run.text || 'Stopped.', at: Date.now(), cites: run.cites, stopped: true });
    else if (err?.code === 'consent') pushMsg(k, { role: 'assistant', consent: true, text: '', at: Date.now() });
    else pushMsg(k, { role: 'assistant', error: true, text: err?.message || String(err), at: Date.now() });
  } finally {
    cancelAnimationFrame(paint);
    running.delete(k);
    saveChats();
    if (active()) ctx.renderMain();
  }
}

/** Update only the answer being written, so the rest of the chat doesn't redraw on every chunk. */
function paintLive(g, text) {
  const live = document.querySelector('.as-msgs [data-live] .as-b');
  if (!live) return;
  const box = live.closest('.as-msgs');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  live.innerHTML = answerHtml(text, running.get(keyOf(g))?.cites || citesFor(g));
  if (atEnd) box.scrollTop = box.scrollHeight;
}
