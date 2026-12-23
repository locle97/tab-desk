// The chat on an open card: you and the card's agents. Messages, what an agent is doing now, its answers
// (formatted: lib/markdown.js), and the composer: "@" picks an agent, "Look only" or "Can change files".
// Rules: lib/chat.js. Storage: lib/chat-run.js. The background page sends the messages.

import { CHATS_KEY, syncChat, runsOfChat, sessionFor, chatWait, answerParts, yesNo, canFix, wantsEdit, defaultAgent, defaultEdit, starters, todoText } from './lib/chat.js';
import * as CR from './lib/chat-run.js';
import * as WR from './lib/work-run.js';
import * as AR from './lib/agent-runs.js';
import * as AI from './lib/ai.js';
import * as AG from './agents-ui.js';
import * as WK from './work-ui.js';
import { LIVE, LEVELS, MAX_MESSAGE, money } from './lib/agents.js';
import { parseTodo, mentionAt, matchAgents } from './lib/work.js';
import { markdown, plain } from './lib/markdown.js';
import { prKey } from './lib/pr.js';

let ctx = null;
let chats = {};
let prCache = {};
const pickedAgent = new Map(); // group id → the agent you picked for the next message
const pickedEdit = new Map();  // group id → may it change files, when you switched it
const stepsOpen = new Set();   // answers (or runs that work) with their steps shown
const waiting = new Map();     // group id → a message that waits for you to give a folder
const answered = new Set();    // answers whose buttons you used or put away
let menu = null;               // { gid, query, i, at } the open agent picker
let toBottom = true;           // the next draw goes to the end of the chat

const SVG = (d, w = 1.7) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICO = {
  send: SVG('<path d="M12 19V5M6 11l6-6 6 6"/>', 2.2), stop: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor"/></svg>', down: SVG('<path d="m7 10 5 5 5-5"/>'),
  eye: SVG('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'), pen: SVG('<path d="M4 20l1-4L16.5 4.5l3 3L8 19z"/>'),
};

export async function initChat(c) {
  ctx = c;
  const got = await chrome.storage.local.get([CHATS_KEY, 'prBadges']);
  chats = got[CHATS_KEY] || {}; prCache = got.prBadges || {};
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.prBadges) prCache = ch.prBadges.newValue || {};
    if (ch[CHATS_KEY]) { chats = ch[CHATS_KEY].newValue || {}; ctx.renderBoardIfShown(); }
  });
  WK.fields.chat = { input: onInput, key: onKey };
  // You're marking text in an answer: the redraw waits until you let go of it.
  document.addEventListener('selectionchange', () => { if (held && !selecting()) { held = false; ctx.renderBoardIfShown(); } });
  document.addEventListener('pointerdown', e => { if (menu && !e.target.closest('.ch-menu, .ch-who')) { menu = null; document.querySelector('.ch-menu')?.remove(); } });
  setInterval(watching, 5000);
}

let held = false;
function selecting() { const s = document.getSelection(); return !!s && !s.isCollapsed && !!s.anchorNode?.parentElement?.closest('.ch-log'); }
/** True while text in the chat is marked: a redraw would lose it. */
export const hold = () => (held = selecting());

/* ---------- the card's chat now ---------- */

const groupOf = r => ({ id: r.g.id, name: r.name });
/** The chat as it is this moment: what's stored, plus what the runs said since. */
function chatOf(r) {
  const item = WK.itemOf(r);
  return { item, chat: syncChat(item && chats[item.id], item, AG.allRuns()) };
}
const contextOf = r => WR.contextOfTabs(r.g.tabs, prCache, ctx.titleOf);
/** Runs the chat tells about; the card shows the others apart. */
export const toldRuns = r => { const { item, chat } = chatOf(r); return runsOfChat(chat, item, AG.allRuns()).map(x => x.id); };

/** Tell the background page which chat you have in front of you, so it doesn't notify you of what you're reading. */
export function watching() {
  const el = document.hasFocus() && document.querySelector('.ch-log:not([hidden])');
  if (!el || !el.offsetParent) return;
  const r = ctx.rowsNow().find(x => x.g.id === +el.dataset.gid);
  if (r) chrome.storage.session.set({ [AR.WATCHING_KEY]: { at: Date.now(), runs: toldRuns(r) } }).catch(() => {});
}

const targetOf = (r, chat) => AG.agentList().find(a => a.id === pickedAgent.get(r.g.id)) || defaultAgent(chat, AG.agentList());
const editOf = (r, chat, item, agent) => pickedEdit.get(r.g.id) ?? (agent ? defaultEdit(chat, agent.id, item && sessionFor(chat, item, AG.allRuns(), agent.id)) : false);

/* ---------- drawing ---------- */

const mins = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`; };
const clock = at => { const d = new Date(at), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${t}`; };
const btn = (act, label, { cls = 'btn sm', data = '', title = '' } = {}) => `<button class="${cls}" data-act="ch-${act}" type="button"${data}${title ? ` title="${ctx.esc(title)}"` : ''}>${label}</button>`;
const agentOf = m => AG.agentList().find(a => a.id === m.agentId) || { name: m.name || m.agentName, color: 'grey' };
const stepList = steps => `<ol class="ch-steps">${steps.map(s => `<li class="${s.kind === 'say' ? 'say' : ''}${s.failed ? ' failed' : ''}">${ctx.esc(s.text)}${s.denied ? ' <em>not allowed</em>' : s.failed ? ' <em>failed</em>' : ''}</li>`).join('')}</ol>`;

export function chatHtml(r) {
  const esc = ctx.esc, id = r.g.id;
  const { item, chat } = chatOf(r);
  const agents = AG.agentList(), runs = AG.allRuns();
  const mine = runsOfChat(chat, item, runs), live = mine.filter(x => LIVE.has(x.status));
  const c = contextOf(r), repo = WR.repoOf(c);
  const agent = targetOf(r, chat);
  const last = chat.msgs.at(-1);
  // What still waits comes after what's being worked on.
  const isWaiting = m => m.from === 'you' && ['queued', 'sending', 'failed'].includes(m.state);
  const at = chat.msgs.findIndex(isWaiting), cut = at < 0 ? chat.msgs.length : at;
  const said = chat.msgs.slice(0, cut), rest = chat.msgs.slice(cut);
  const waitOf = m => (m.state === 'queued' ? chatWait(m, { chat, item, items: WK.allItems(), runs, agents }) : null);
  const starting = rest.filter(m => m.state === 'sending' || (m.state === 'queued' && !waitOf(m)));
  const joining = m => m.joined && live.some(x => x.id === m.runId && !(x.taken || []).includes(m.id));
  const log = [
    ...said.map(m => (m.from === 'you' ? yours(m, joining(m) ? `${esc(m.agentName)} reads this after its current step` : '') : theirs(m, { repo, last: m === last && !live.length, r, chat, item }))),
    ...live.map(x => working(x, live.length > 1)),
    ...rest.map(m => { const w = waitOf(m); return yours(m, w ? `${esc(w.text)}${w.why === 'folder' ? ` ${btn('anyway', 'Send anyway', { cls: 'link' })}` : ''} ${btn('unsay', 'Cancel', { cls: 'link' })}` : m.state === 'failed' ? `<span class="bad">${esc(m.error)}</span> ${btn('again', 'Try again', { cls: 'link' })} ${btn('unsay', 'Remove', { cls: 'link' })}` : ''); }),
    ...starting.filter(m => !live.some(x => x.agentId === m.agentId)).map(m => entry(agentOf(m), '', `<div class="ch-now" role="status">${SPIN}<span>Starting…</span></div>`, `s-${m.id}`)),
  ];
  const n = r.g.tabs.length;
  const empty = `<div class="ch-empty"><p class="h">What do you want to know or get done?</p>
    <p class="s">${n ? `The agent gets this card’s ${n === 1 ? 'tab, and what you noted about it' : `${n} tabs, and what you noted about them`}.` : 'Open tabs in this group, and the agent gets them too.'}</p>
    ${starters(c, { failing: p => prCache[prKey(p.repo, p.number)]?.data?.ci?.state === 'fail' }).map(q => `<button type="button" data-act="ch-idea">${esc(q)}</button>`).join('')}</div>`;
  return `<section class="ch" data-gid="${id}" aria-label="Chat">
    <div class="ch-log" data-gid="${id}" role="log" aria-live="polite" tabindex="-1"><div class="ch-in">${log.length ? log.join('') : empty}</div></div>
    ${composer(r, { chat, item, agent, live })}
  </section>`;
}
const SPIN = '<span class="ai-spin" aria-hidden="true"></span>';

function yours(m, under = '') {
  const esc = ctx.esc;
  if (m.todo) return `<div class="ch-task" data-msg="${esc(m.id)}"><span>To-do for ${esc(m.agentName)}</span> ${esc(plain(m.text) || 'Work on this card')}</div>`;
  const text = esc(m.text).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, u => `<a href="${u}" target="_blank" rel="noreferrer noopener">${u}</a>`);
  return `<div class="ch-you" data-msg="${esc(m.id)}"><div class="ch-bubble" title="To ${esc(m.agentName)}, ${esc(clock(m.at))}">${text}</div>${under ? `<div class="ch-under">${under}</div>` : ''}</div>`;
}
const entry = (a, meta, body, key) => `<article class="ch-msg" data-msg="${ctx.esc(key)}">${AG.avatar(a)}<div class="ch-body"><header><b>${ctx.esc(a.name)}</b>${meta ? `<span>${meta}</span>` : ''}</header>${body}</div></article>`;

/** An agent at work: what it does right now, and what it did so far when you ask. */
function working(x, several) {
  const esc = ctx.esc, key = `live-${x.id}`, open = stepsOpen.has(key);
  const from = Math.max(x.answers?.at(-1)?.at || 0, 0);
  const steps = (x.steps || []).filter(s => s.kind !== 'you' && s.at > from);
  const said = [...steps].reverse().find(s => s.kind === 'say');
  return entry(agentOf(x), '', `${said ? `<p class="ch-aside">${esc(plain(said.text))}</p>` : ''}<div class="ch-now" role="status">${SPIN}<span title="${esc(x.now || '')}">${esc(x.now || (x.status === 'starting' ? 'Starting…' : 'Thinking…'))}</span></div>
    <div class="ch-tools">${steps.length ? btn('steps', `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} so far`, { cls: 'link', data: ` aria-expanded="${open}" data-key="${esc(key)}"` }) : ''}${several ? btn('stop', 'Stop', { cls: 'link', data: ` data-run="${esc(x.id)}"` }) : ''}</div>${open ? stepList(steps) : ''}`, key);
}

/** An agent's answer. */
function theirs(m, { repo, last, r, chat, item }) {
  const esc = ctx.esc, a = agentOf(m), p = answerParts(m.text), open = stepsOpen.has(m.id);
  const took = m.startedAt && m.at > m.startedAt ? mins(m.at - m.startedAt) : '';
  const steps = m.count ? `${m.count} ${m.count === 1 ? 'step' : 'steps'}${took ? ` in ${took}` : ''}` : '';
  const md = t => `<div class="md">${markdown(t, { repo })}</div>`;
  const next = p.next, can = last && !answered.has(m.id);
  const acts = [];
  if (can && p.question) {
    const ask = editOf(r, chat, item, a) ? false : wantsEdit(m, p);
    if (ask) acts.push(btn('allow', 'Allow changes', { cls: 'btn sm primary' }), btn('no', 'Not now'));
    else if (yesNo(p.question)) acts.push(btn('yes', 'Yes, go ahead', { cls: 'btn sm primary' }), btn('no', 'Not now'));
  } else if (can && m.error) acts.push(btn('retry', m.stopped ? 'Continue' : 'Try again'));
  else if (can) {
    if (m.level === 'read' && (canFix(p) || wantsEdit(m, p))) acts.push(btn('fix', 'Fix it', { cls: 'btn sm primary', title: 'Let it change files, and do what it found' }));
    acts.push(...next.map(q => btn('next', esc(plain(q)), { cls: 'btn sm soft' })));
  }
  const tools = p.body || p.question ? `<div class="ch-tools">${btn('copy', 'Copy', { cls: 'link', title: 'Copy this answer as Markdown' })}${item && !answered.has(`todo-${m.id}`) ? btn('todo', 'Make it a to-do', { cls: 'link' }) : ''}</div>` : '';
  return entry(a, `<time title="${esc(new Date(m.at).toLocaleString())}">${esc(clock(m.at))}</time>`, `
    ${steps ? `<div class="ch-tools top">${m.steps.length ? btn('steps', steps, { cls: 'link', data: ` aria-expanded="${open}" data-key="${esc(m.id)}"` }) : `<span>${steps}</span>`}</div>` : ''}${open ? stepList(m.steps) : ''}
    ${p.body ? md(p.body) : !p.question && !m.error && !p.notDone ? '<p class="ch-aside">It finished without saying anything.</p>' : ''}
    ${p.notDone ? `<div class="ch-box bad"><b>Not done</b>${md(p.notDone)}</div>` : ''}
    ${m.error ? `<div class="ch-box${m.stopped ? '' : ' bad'}">${esc(m.error)}</div>` : ''}
    ${p.question ? `<div class="ch-box ask"><b>${esc(a.name)} needs you</b>${md(p.question)}</div>` : ''}
    ${p.facts.length ? `<div class="ch-learned">Remembered for next time: ${p.facts.map(f => esc(f)).join(' ')}</div>` : ''}
    ${acts.length ? `<div class="ch-acts">${acts.join('')}</div>` : ''}${tools}`, m.id);
}

/* ---------- the composer ---------- */

function composer(r, { chat, item, agent, live }) {
  const esc = ctx.esc, id = r.g.id, key = `chMsg-${id}`;
  if (!agent) return `<div class="ch-compose"><p class="ch-aside">You have no agents. <button class="link" data-act="ch-agents" type="button">Add one in Settings</button></p></div>`;
  const draft = WK.draftOf(key), allow = editOf(r, chat, item, agent);
  const lv = agent.level === 'read' ? 'edit' : agent.level;
  const working = live.some(x => x.agentId === agent.id);
  const hint = working ? 'Add something while it works' : chat.msgs.length ? `Reply to ${agent.name}, or @ another agent` : 'Ask a question or say what to do. @ picks an agent.';
  const stop = live.length === 1 && !draft.trim() ? live[0] : null;
  return `<div class="ch-compose" data-gid="${id}">
    ${waiting.has(id) ? `<div class="wk-ask-folder"><label for="chFolder-${id}">Which folder on this computer should it work in? You’re asked once per card.</label><div class="wk-line"><input type="text" id="chFolder-${id}" data-wk="chat" data-chf list="chFolders" spellcheck="false" placeholder="~/code/app" value="${esc(WK.draftOf(`chFolder-${id}`))}">${btn('folder', 'Use this folder', { cls: 'btn sm primary' })}</div>${WK.folderOptions('chFolders')}</div>` : ''}
    ${menu?.gid === id ? menuHtml(agent) : ''}
    <div class="ch-field"><textarea id="${key}" data-wk="chat" rows="2" maxlength="${MAX_MESSAGE}" placeholder="${esc(hint)}" aria-label="Message to ${esc(agent.name)}">${esc(draft)}</textarea>
      <div class="ch-row"><button class="ch-who" data-act="ch-who" type="button" aria-haspopup="listbox" aria-expanded="${menu?.gid === id}" title="Who gets your message. You can also type @">${AG.avatar(agent)}<span>${esc(agent.name)}</span>${ICO.down}</button>
        <button class="ch-mode${allow ? ' on' : ''}" data-act="ch-mode" type="button" aria-pressed="${allow}" title="${esc(allow ? `${LEVELS[lv].sub} Click for Look only.` : 'It reads and searches, and changes nothing. Click to let it change files.')}">${allow ? ICO.pen : ICO.eye}<span>${allow ? 'Can change files' : 'Look only'}</span></button>
        <span class="grow"></span>
        ${stop ? `<button class="ch-send stop" data-act="ch-stop" data-run="${esc(stop.id)}" type="button" title="Stop ${esc(stop.name)}" aria-label="Stop ${esc(stop.name)}">${ICO.stop}</button>` : `<button class="ch-send" data-act="ch-send" type="button" title="Send (Enter)" aria-label="Send">${ICO.send}</button>`}</div></div></div>`;
}
const menuList = () => matchAgents(menu.query, AG.agentList());
function menuHtml(agent) {
  const esc = ctx.esc, list = menuList();
  if (!list.length) return '';
  menu.i = Math.min(menu.i, list.length - 1);
  return `<div class="ch-menu" role="listbox" aria-label="Agents">${list.map((a, i) => `<button type="button" role="option" tabindex="-1" data-act="ch-pick" data-agent="${esc(a.id)}" aria-selected="${i === menu.i}">${AG.avatar(a)}<span><b>${esc(a.name)}${a.id === agent.id ? ' <i>now</i>' : ''}</b><span>${esc(a.instructions.split(/(?<=[.!?:])\s/)[0].replace(/[:.]$/, ''))}</span></span></button>`).join('')}</div>`;
}

/* ---------- keeping your place through redraws ---------- */

let spot = null;
/** Before a redraw: where the chat was scrolled, and the code blocks in it. */
export function keepPlace(openId) {
  const el = document.querySelector('.ch-log');
  const same = el && +el.dataset.gid === openId && !toBottom;
  spot = { top: same ? el.scrollTop : 0, end: !same || el.scrollHeight - el.scrollTop - el.clientHeight < 60, sides: [...(el?.querySelectorAll('.md pre, .md-table') || [])].map((n, i) => [i, n.scrollLeft]).filter(x => x[1]) };
  toBottom = false;
  queueMicrotask(() => {
    const n = document.querySelector('.ch-log');
    if (!n) { toBottom = true; return; }
    const wide = n.querySelectorAll('.md pre, .md-table');
    for (const [i, x] of spot.sides) if (wide[i]) wide[i].scrollLeft = x;
    // A long answer that just came in starts at its top, not at its end.
    const lastMsg = [...n.querySelectorAll('[data-msg]')].at(-1);
    if (!spot.end) n.scrollTop = spot.top;
    else if (lastMsg && lastMsg.classList.contains('ch-msg') && lastMsg.offsetHeight > n.clientHeight) n.scrollTop = lastMsg.dataset.msg === endOf ? Math.max(spot.top, lastMsg.offsetTop - 12) : lastMsg.offsetTop - 12;
    else n.scrollTop = n.scrollHeight;
    endOf = lastMsg?.dataset.msg || '';
    grow(document.querySelector('.ch-field textarea'));
  });
}
let endOf = '';
/** The field grows with what you write, up to a third of the page. */
function grow(el) { if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, Math.max(120, innerHeight / 3))}px`; }

/* ---------- typing ---------- */

const rowOfEl = el => ctx.rowsNow().find(r => r.g.id === +el.closest('[data-gid]')?.dataset.gid);
function onInput(el) {
  if (el.dataset.chf !== undefined) return;
  grow(el);
  const gid = +el.closest('[data-gid]').dataset.gid;
  const m = mentionAt(el.value, el.selectionStart, AG.agentList());
  const was = menu, had = !!el.closest('.ch-compose').querySelector('.ch-send.stop') === !!el.value.trim();
  menu = m ? { gid, query: m.query.trim(), i: was?.query === m.query.trim() ? was.i : 0, at: m.from } : null;
  // The picker opens, narrows or closes, or Stop turns into Send.
  if (menu || was || had) ctx.renderMain();
}
/** Keys in the composer. Returns true when handled. */
function onKey(e, el) {
  if (el.dataset.chf !== undefined) { if (e.key === 'Enter') { handleChatAction('ch-folder', el, e, rowOfEl(el)); return true; } return false; }
  const list = menu ? menuList() : [];
  if (list.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { menu.i = (menu.i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length; ctx.renderMain(); return true; }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { pick(rowOfEl(el), list[menu.i].id); return true; }
  }
  if (menu && e.key === 'Escape') { menu = null; ctx.renderMain(); return true; }
  if (e.key === 'Enter' && !e.shiftKey) { handleChatAction('ch-send', el, e, rowOfEl(el)); return true; }
  return false;
}
/** Give the next message to this agent; the "@name" you typed for it goes. */
function pick(r, agentId) {
  const id = r.g.id, el = document.getElementById(`chMsg-${id}`);
  if (menu?.at !== undefined && el) {
    const v = el.value.slice(0, menu.at) + el.value.slice(el.selectionStart).replace(/^ /, '');
    WK.setDraft(el.id, v); el.value = v; el.setSelectionRange(menu.at, menu.at);
  }
  menu = null;
  if (targetOf(r, chatOf(r).chat)?.id !== agentId) pickedEdit.delete(id);
  pickedAgent.set(id, agentId);
  focus(id);
}
function focus(id) { ctx.renderMain(); requestAnimationFrame(() => document.getElementById(`chMsg-${id}`)?.focus({ preventScroll: true })); }
/** Open the chat's composer, with words in it. */
export function compose(r, text = '') {
  const key = `chMsg-${r.g.id}`;
  if (text) WK.setDraft(key, text);
  toBottom = true;
  focus(r.g.id);
}

/* ---------- actions ---------- */

const NATIVE_NO = 'Chrome didn’t allow talking to the Claude Code helper. Set it up in Settings › General › Cloud › Claude Code.';
const fail = e => ctx.toast(ctx.esc(e?.message || String(e)));

/** Send a message. o: { agent, edit, keep }. Asks for a folder first when none is known. Call it inside the click. */
export function sendMessage(r, text, { agent, edit = false, keep = false }) {
  const ok = AI.requestNativeAccess();
  const item = WK.itemOf(r), id = r.g.id;
  toBottom = true;
  const back = () => { if (!WK.draftOf(`chMsg-${id}`)) WK.setDraft(`chMsg-${id}`, text); ctx.renderMain(); };
  return (async () => {
    if (!(await ok)) { back(); throw new Error(NATIVE_NO); }
    if (!WR.folderFor(item, agent, AG.folderMap(), WR.repoOf(contextOf(r)))) {
      waiting.set(id, { text, agent, edit, keep });
      ctx.renderMain();
      requestAnimationFrame(() => document.getElementById(`chFolder-${id}`)?.focus());
      return;
    }
    await CR.say(groupOf(r), { text, agent, edit, keep }).catch(e => { back(); throw e; });
  })().catch(fail);
}

/** data-act="ch-…" clicks. Returns true when handled. */
export function handleChatAction(a, el, e, r) {
  if (a === 'ch-agents') { ctx.openSettings({ tab: 'agents' }); return true; }
  if (!r) return false;
  const id = r.g.id, key = `chMsg-${id}`, agents = AG.agentList();
  const { item, chat } = chatOf(r);
  const target = targetOf(r, chat), m = chat.msgs.find(x => x.id === el.closest('[data-msg]')?.dataset.msg);
  /** Say this to the agent whose answer the button is on. */
  const reply = (text, edit) => {
    const agent = agents.find(x => x.id === m?.agentId) || target;
    if (m) answered.add(m.id);
    pickedAgent.set(id, agent.id);
    if (edit) pickedEdit.set(id, true); else if (agent.id !== target?.id) pickedEdit.delete(id);
    sendMessage(r, text, { agent, edit: edit || editOf(r, chat, item, agent) });
  };
  switch (a) {
    case 'ch-send': {
      const typed = document.getElementById(key)?.value || '';
      const said = parseTodo(typed, agents);
      // "@CI fixer fix it" goes to the CI fixer; "@me" means nothing here, so the words stay as they are.
      const agent = said.agent || target, text = (said.agent ? said.text : typed).trim();
      if (!text || !agent) { if (said.agent) pickedAgent.set(id, agent.id); focus(id); return true; }
      if (agent.id !== target?.id) pickedEdit.delete(id);
      pickedAgent.set(id, agent.id);
      const edit = editOf(r, chat, item, agent);
      menu = null; WK.setDraft(key, '');
      sendMessage(r, text, { agent, edit });
      focus(id);
      return true;
    }
    case 'ch-idea': sendMessage(r, el.textContent.trim(), { agent: target, edit: false }); return true;
    case 'ch-next': reply(el.textContent.trim()); return true;
    case 'ch-fix': reply('Fix it.', true); return true;
    case 'ch-allow': reply('Yes, you may change files now. Go ahead.', true); return true;
    case 'ch-yes': reply('Yes, go ahead.'); return true;
    case 'ch-retry': {
      const i = chat.msgs.indexOf(m), asked = chat.msgs.slice(0, i).reverse().find(x => x.from === 'you' && x.runId === m.runId);
      const agent = agents.find(x => x.id === m.agentId) || target;
      answered.add(m.id);
      sendMessage(r, m.stopped || !asked ? 'Go on where you stopped.' : asked.text, { agent, edit: !!asked?.edit, keep: !asked || !!asked.todo || !!asked.keep });
      return true;
    }
    case 'ch-no': answered.add(m.id); ctx.renderMain(); return true;
    case 'ch-mode': pickedEdit.set(id, !editOf(r, chat, item, target)); focus(id); return true;
    case 'ch-who': menu = menu?.gid === id ? null : { gid: id, query: '', i: Math.max(0, agents.findIndex(x => x.id === target?.id)) }; focus(id); return true;
    case 'ch-pick': pick(r, el.dataset.agent); return true;
    case 'ch-stop': { const x = AG.allRuns().find(y => y.id === el.dataset.run); if (x) AR.stopRun(x.id).then(() => ctx.toast(`Stopping ${ctx.esc(x.name)}…`), fail); return true; }
    case 'ch-steps': stepsOpen.has(el.dataset.key) ? stepsOpen.delete(el.dataset.key) : stepsOpen.add(el.dataset.key); ctx.renderMain(); return true;
    case 'ch-again': CR.resend(item.id, m.id).catch(fail); return true;
    case 'ch-anyway': CR.resend(item.id, m.id, { anyway: true }).catch(fail); return true;
    case 'ch-unsay': CR.unsay(item.id, m.id).catch(fail); return true;
    case 'ch-copy': { const p = answerParts(m.text); copy([p.body, p.question].filter(Boolean).join('\n\n'), el); return true; }
    case 'ch-todo': {
      const p = answerParts(m.text), text = todoText(p.body || p.question);
      answered.add(`todo-${m.id}`);
      WR.addTodo(groupOf(r), { text }).then(i => { const t = i.todos.at(-1); ctx.toast('Added to this card’s to-dos.', () => WR.removeTodo(groupOf(r), t.id)); ctx.renderBoardIfShown(); }, fail);
      return true;
    }
    case 'ch-folder': {
      const input = document.getElementById(`chFolder-${id}`), folder = input.value.trim(), w = waiting.get(id);
      if (!folder) { input.focus(); return true; }
      AI.requestNativeAccess();
      AR.checkFolder(folder).then(async f => {
        if (!f.exists) throw new Error(f.message);
        await WR.setFolder(groupOf(r), folder);
        waiting.delete(id); WK.setDraft(input.id, ''); toBottom = true;
        await CR.say(groupOf(r), w);
        focus(id);
      }).catch(fail);
      return true;
    }
    case 'ch-new':
      CR.clearChat(item.id).then(old => { pickedAgent.delete(id); pickedEdit.delete(id); ctx.renderBoardIfShown(); ctx.toast('Started a new chat. Agents begin fresh.', () => old && CR.restoreChat(item.id, old)); }, fail);
      return true;
  }
  return false;
}
/** "New chat", when there is one to leave. */
export function newChatLink(r) {
  const { item, chat } = chatOf(r);
  const live = runsOfChat(chat, item, AG.allRuns()).some(x => LIVE.has(x.status));
  return chat.msgs.length && !live ? btn('new', 'New chat', { cls: 'link', title: 'Start over: agents forget this conversation' }) : '';
}
/** Copy text, and say so on the button. */
export function copy(text, el) {
  navigator.clipboard.writeText(text).then(() => { const was = el.textContent; el.textContent = 'Copied'; setTimeout(() => { el.textContent = was; }, 1500); }, () => ctx.toast('Couldn’t copy to the clipboard.'));
}
export const costOf = r => money(runsOfChat(chatOf(r).chat, WK.itemOf(r), AG.allRuns()).reduce((n, x) => n + (x.costUsd || 0), 0));
