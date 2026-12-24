// Work items on the board: the team strip on top, a task's to-dos on its row, and on its open card the
// to-dos (type "@" to hand one to an agent) and the notes agents share.
// Rules: lib/work.js. Storage and the queue: lib/work-run.js. Agents and their runs: agents-ui.js.

import * as WR from './lib/work-run.js';
import { ITEMS_KEY, LINKS_KEY, MAX_TEXT, findItem, parseTodo, mentionAt, matchAgents, waitReason, progressOf, toCheck, teamState } from './lib/work.js';
import { DEFAULT_AGENTS, MAX_AGENTS, MAX_TASK, LIVE, LEVEL_SHORT, doingOf } from './lib/agents.js';
import * as AR from './lib/agent-runs.js';
import * as AI from './lib/ai.js';
import * as AG from './agents-ui.js';
import { sessionFor } from './lib/chat.js';
import { say, loadChats } from './lib/chat-run.js';
import { plain } from './lib/markdown.js';

let ctx = null;
let items = {};
let links = {};
const drafts = new Map();      // field id → what you typed and haven't saved
const afters = new Set();      // groups whose next to-do waits for the one above
const opened = new Set();      // to-dos you opened
const isOpen = t => opened.has(t.id) || (!!t.runId && AG.isUnfolded(t.runId)); // a run can be opened from elsewhere: a notification, the sheet
const replying = new Set();    // to-dos with their reply box open
const needFolder = new Map();  // group id → Set of to-dos that start once you give a folder
let editingId = '';            // the to-do whose words you're changing
let lastInput = 0, composing = false, redraw = 0;

const NATIVE_NO = 'Chrome didn’t allow talking to the Claude Code helper. Set it up in Settings › General › Cloud › Claude Code.';
const TYPING_MS = 1200;

export async function initWork(c) {
  ctx = c;
  const [a, b] = await Promise.all([chrome.storage.local.get(ITEMS_KEY), chrome.storage.session.get(LINKS_KEY)]);
  items = a[ITEMS_KEY] || {};
  links = b[LINKS_KEY] || {};
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch[ITEMS_KEY]) items = ch[ITEMS_KEY].newValue || {};
    else if (area === 'session' && ch[LINKS_KEY]) links = ch[LINKS_KEY].newValue || {};
    else return;
    ctx.renderBoardIfShown();
  });
  document.addEventListener('input', onInput);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('focusout', onLeave);
  document.addEventListener('compositionstart', e => { if (fieldOf(e.target)) composing = true; });
  document.addEventListener('compositionend', () => { composing = false; });
}

const groups = () => ctx.rowsNow().map(r => ({ id: r.g.id, name: r.name }));
export const allItems = () => items;
export const itemOf = r => findItem(items, links, { id: r.g.id, name: r.name }, groups());
const groupOf = r => ({ id: r.g.id, name: r.name });
export const openTodos = r => (itemOf(r)?.todos || []).filter(t => t.state !== 'done' || (t.agentId && !t.checked)).length;
export const toCheckOf = r => toCheck(itemOf(r)).length;

/* ---------- typing: redraws wait, and what you typed survives them ---------- */

const fieldOf = el => el?.closest?.('[data-wk]');
/** True while you're typing in a card; the redraw comes once you pause. */
export function typing() {
  if (!fieldOf(document.activeElement) || !(composing || Date.now() - lastInput < TYPING_MS)) return false;
  clearTimeout(redraw);
  redraw = setTimeout(() => ctx.renderBoardIfShown(), TYPING_MS + 100);
  return true;
}
/** Called before a redraw: puts the caret back in the field you were in. */
export function keepFocus() {
  const el = document.activeElement;
  if (!fieldOf(el) || !el.id) return;
  const { id, selectionStart: a, selectionEnd: b, scrollTop } = el;
  queueMicrotask(() => {
    const n = document.getElementById(id);
    if (!n || n === document.activeElement) return;
    n.focus({ preventScroll: true });
    try { n.setSelectionRange(a, b); } catch {}
    n.scrollTop = scrollTop;
    if (n.dataset.wk === 'add' || n.dataset.wk === 'edit') picker(n);
  });
}
/** What you typed in a field and haven't sent. */
export const draftOf = id => drafts.get(id) || '';
export const setDraft = (id, v) => { if (v) drafts.set(id, v); else drafts.delete(id); lastInput = 0; };
/** Fields another part of the card owns, by data-wk: { input(el), key(e, el) → handled }. */
export const fields = {};
export const folderOptions = id => `<datalist id="${id}">${[...new Set([...Object.values(AG.folderMap()), ...AG.agentList().map(a => a.folder)].filter(Boolean))].map(f => `<option value="${ctx.esc(f)}"></option>`).join('')}</datalist>`;
const done = id => { drafts.delete(id); lastInput = 0; };

/* ---------- the team strip ---------- */

const TEAM_WORD = { ready: 'Ready', working: 'Working', ask: 'Needs you' };
/** One quiet line: who needs you and who works by name, the ready ones as avatars. */
export function teamStrip() {
  const esc = ctx.esc;
  const team = teamState(AG.agentList(), AG.allRuns());
  if (!team.length) return '';
  const order = { ask: 0, working: 1, ready: 2 };
  const ready = team.filter(x => x.state === 'ready').length;
  return `<section class="wk-team" aria-label="Your agents">${[...team].sort((a, b) => order[a.state] - order[b.state]).map(({ agent: a, state, count }) => {
    const word = `${TEAM_WORD[state]}${count > 1 ? ` ×${count}` : ''}`;
    const tip = state === 'ready' ? `${a.name}: ready` : `${a.name}: ${word}. Click to see the work.`;
    return `<button class="wk-agent st-${state}" data-act="wk-agent" data-agent="${esc(a.id)}" type="button" title="${esc(tip)}" aria-label="${esc(tip)}">${avatar(a)}${state === 'ready' ? '' : `<span class="n">${esc(a.name)}</span><span class="s">${esc(word)}</span>`}</button>`;
  }).join('')}${ready ? `<span class="wk-ready">${ready} ready</span>` : ''}<button class="link wk-guide" data-act="wk-guide" type="button" title="What every agent reads: your instructions, what your tabs are for, project context and memory">Agent guide</button></section>`;
}
const avatar = a => AG.avatar(a);
const agentOf = t => AG.agentList().find(a => a.id === t.agentId) || { name: t.agentName, color: 'grey' };

/* ---------- a to-do in words ---------- */

/** { cls, label, detail } of a to-do. */
function stateOf(item, t) {
  if (!t.agentId) return t.state === 'done' ? { cls: 'done', label: '' } : { cls: 'mine', label: '' };
  switch (t.state) {
    case 'queued': return { cls: 'wait', label: waitReason(items, AG.allRuns(), AG.agentList(), item, t)?.text || 'Starting soon' };
    case 'starting': return { cls: 'run', label: 'Starting…' };
    case 'working': { const r = runOf(t); return { cls: 'run', label: r ? doingOf(r) : 'Working' }; }
    case 'ask': return { cls: 'ask', label: 'Needs you' };
    case 'done': return t.checked ? { cls: 'done', label: '' } : { cls: 'check', label: 'Done. Take a look' };
    case 'failed': return { cls: 'fail', label: 'Not done' };
    default: return { cls: 'open', label: '' };
  }
}
// A to-do with no words: what a starter agent does with a card.
const JOB = { 'ci-fixer': 'Fix the failing checks', 'review-answerer': 'Answer the review comments', 'pr-babysitter': 'Look after the pull request', investigator: 'Find out why', deployer: 'Deploy to test', reproducer: 'Reproduce the problem' };
const runOf = t => AG.allRuns().find(r => r.id === t.runId);
const words = t => t.text || (t.agentId ? runOf(t)?.task || JOB[t.agentId] || 'Work on this card' : 'To-do');

/** A card's one line on the board: who's on it or what waits for you, and how many to-dos are done. */
export function cardLine(r, resolve = '') {
  const item = itemOf(r);
  const { done: n, total } = progressOf(item);
  const runs = AG.openRunsOf(r.name);
  const seen = new Set((item?.todos || []).filter(t => t.checked).map(t => t.runId));
  const check = toCheck(item).length;
  const active = runs.some(x => LIVE.has(x.status) || x.status === 'needs_you');
  const say = active ? AG.rowChip(r.name)
    : check ? `<button class="ag-chip st-done" data-act="b-open" data-view="todos" type="button">${CHECK}<span>${check} to check</span></button>`
      : runs[0] && !seen.has(runs[0].id) ? AG.rowChip(r.name) : '';
  if (!say && !total) return '';
  return `<div class="wk-line1">${say}${total ? `<span class="wk-count" title="${n} of ${total} to-dos done">${n}/${total}</span>` : ''}${say ? resolve : ''}</div>`;
}
const CHECK = '<svg class="wk-ck" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/* ---------- the open card ---------- */

const DOT = '<span class="ai-spin" aria-hidden="true"></span>';
/** The runs the card's to-dos tell about. */
export const toldRuns = r => new Set([...leaving, ...(itemOf(r)?.todos || []).map(t => t.runId).filter(Boolean)]);
const leaving = new Set(); // runs of to-dos just removed, until Undo is past

export function cardWork(r) {
  const esc = ctx.esc;
  const item = itemOf(r);
  const id = r.g.id;
  const todos = item?.todos || [];
  const { done: n, total } = progressOf(item);
  const add = `wkAdd-${id}`, fold = `wkFolder-${id}`;
  const draft = drafts.get(add) || '';
  const last = todos.at(-1);
  return `<section class="wk" data-gid="${id}">
    <div class="b-label">To-dos${total ? ` <span class="wk-of">${n} of ${total} done</span>` : ''}</div>
    ${total ? `<ol class="wk-list">${todos.map(t => todoLi(item, t)).join('')}</ol>` : ''}
    ${needFolder.has(id) ? `<div class="wk-ask-folder"><label for="${fold}">Which folder on this computer should agents work in?</label><div class="wk-line"><input type="text" id="${fold}" data-wk="folder" list="wkFolders" spellcheck="false" placeholder="~/code/app" value="${esc(drafts.get(fold) ?? item?.folder ?? '')}"><button class="btn sm primary" data-act="wk-folder" type="button">Use this folder</button></div>
      ${folderOptions('wkFolders')}</div>` : ''}
    <div class="wk-add${hands(draft) ? ' hands' : ''}"><div class="wk-line"><input type="text" id="${add}" data-wk="add" maxlength="${MAX_TEXT}" autocomplete="off" role="combobox" aria-expanded="false" aria-autocomplete="list" placeholder="${total ? 'Add a to-do, @ for an agent' : 'What’s next? Type @ to give it to an agent'}" aria-label="Add a to-do" value="${esc(draft)}"><button class="btn sm primary" data-act="wk-add" type="button">Add</button></div>
      ${last && last.state !== 'done' ? `<label class="wk-wait"><input type="checkbox" data-wkafter="${id}"${afters.has(id) ? ' checked' : ''}> Start after the one above is done</label>` : ''}</div>
    ${total ? '' : `<div class="wk-quick"><span>Or hand this card to</span>${AG.agentList().map(a => `<button type="button" data-act="wk-quick" data-agent="${esc(a.id)}" title="${esc(a.instructions.split(/(?<=[.!?])\s/)[0])}">${avatar(a)}${esc(a.name)}</button>`).join('')}</div>`}
  </section>`;
}
/** Does this text hand the to-do to an agent? */
const hands = text => !!parseTodo(text, AG.agentList()).agent;
/** Where agents work, at the foot of the card. */
export function folderLine(r) {
  const folder = itemOf(r)?.folder;
  return folder && !needFolder.has(r.g.id) ? `<span class="wk-folder" title="${ctx.esc(folder)}">Agents work in <b>${ctx.esc(folder.split(/[\\/]/).filter(Boolean).at(-1) || folder)}</b> <button class="link" data-act="wk-refolder" type="button">Change</button> <button class="link" data-act="wk-guide" type="button" title="This project’s context and memory">Context</button></span>` : '';
}

/** One to-do: a line you can read at a glance. What you must do is on it; everything else shows when you click it. */
function todoLi(item, t) {
  const esc = ctx.esc;
  const s = stateOf(item, t);
  const run = runOf(t);
  const busy = t.state === 'starting' || t.state === 'working';
  const btn = (act, label, cls = 'link', title = '') => `<button class="${cls}" data-act="wk-${act}" type="button"${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
  if (editingId === t.id) {
    const key = `wkEdit-${t.id}`;
    return `<li class="wk-todo" data-todo="${t.id}"><div class="wk-add"><div class="wk-line"><input type="text" id="${key}" data-wk="edit" maxlength="${MAX_TEXT}" autocomplete="off" aria-label="Change this to-do" value="${esc(drafts.get(key) ?? '')}">${btn('save', 'Save', 'btn sm primary')}${btn('unedit', 'Cancel')}</div></div></li>`;
  }
  const open = isOpen(t);
  // On the line: the one thing that's yours to do. Behind the click: the rest.
  const main = [], more = [];
  if (t.agentId) {
    if (t.state === 'open') main.push(btn('start', 'Start', 'btn sm'));
    if (t.state === 'done' && !t.checked) main.push(btn('ok', 'Looks right', 'btn sm', 'You checked the result'), btn('more', 'Ask for more', 'btn sm ghost'));
    if (t.state === 'failed') main.push(btn('start', 'Start again', 'btn sm'), run && !LIVE.has(run.status) ? btn('more', 'Reply', 'btn sm ghost') : '');
    if (t.state === 'done' && t.checked && run) more.push(btn('more', 'Ask for more'));
    if (t.state === 'queued') more.push(waitReason(items, AG.allRuns(), AG.agentList(), item, t)?.why === 'full' ? '' : btn('anyway', 'Start anyway', 'link', 'Don’t wait. Agents that edit in one folder at the same time can get in each other’s way.'), btn('unqueue', 'Don’t start'));
    if (t.state === 'working') more.push(btn('stop', 'Stop'));
  }
  if (!busy) more.push(btn('edit', 'Edit'), btn('remove', 'Remove'));
  const reply = run && (t.state === 'ask' || replying.has(t.id));
  const key = `wkReply-${t.id}`;
  const label = t.state === 'done' ? 'Done. Click to put it back' : 'Mark it done';
  const said = ['ask', 'failed'].includes(t.state) ? t.error : t.state === 'done' && !t.checked && !open ? t.result : '';
  return `<li class="wk-todo st-${s.cls}${open ? ' open' : ''}" data-todo="${t.id}">
    <button class="wk-box" data-act="wk-tick" type="button" role="checkbox" aria-checked="${t.state === 'done'}" aria-label="${esc(`${label}: ${words(t)}`)}" title="${busy ? 'An agent is on it' : label}"${busy ? ' disabled' : ''}>${busy ? DOT : t.state === 'done' ? CHECK : ''}</button>
    <div class="wk-body"><button class="wk-text" data-act="wk-open" type="button" aria-expanded="${open}"><span class="t">${esc(words(t))}</span>${t.agentId ? `<span class="wk-who" title="${esc(t.agentName)}">${avatar(agentOf(t))}<span>${esc(t.agentName)}</span></span>` : ''}</button>${!t.agentId && t.state !== 'done' ? btn('chat', 'Ask an agent', 'link wk-chat', 'Talk about this to-do in the chat') : ''}
      ${s.label ? `<div class="wk-state">${esc(s.label)}</div>` : ''}
      ${said ? `<p class="wk-said">${esc(plain(said))}</p>` : ''}
      ${reply ? `<div class="wk-line"><input type="text" id="${key}" data-wk="reply" maxlength="${MAX_TASK}" placeholder="${t.state === 'ask' ? 'Your answer' : `Tell ${esc(t.agentName)} what’s left`}" aria-label="Reply to ${esc(t.agentName)}" value="${esc(drafts.get(key) ?? '')}">${btn('reply', 'Send', 'btn sm primary')}</div>` : main.length ? `<div class="wk-main">${main.join('')}</div>` : ''}
      ${open ? `${run ? AG.runInTodo(run) : ''}<div class="wk-acts">${more.join('')}${run ? `<span class="ag-meta">${esc(AG.metaOf(run))}</span>` : ''}</div>` : ''}</div></li>`;
}

/* ---------- the @ picker ---------- */

let pick = null; // { input, el, from, query, list, i }
const closePicker = () => { pick?.el.remove(); pick?.input.setAttribute('aria-expanded', 'false'); pick = null; };
/** Under a to-do field: the agents an "@" could mean, "Me", and starter agents you don't have. */
function picker(input) {
  const agents = AG.agentList();
  const m = mentionAt(input.value, input.selectionStart, agents);
  const was = pick?.input === input ? pick.i : 0;
  closePicker();
  if (!m) return;
  const esc = ctx.esc;
  const names = new Set(agents.flatMap(a => [a.name.toLowerCase(), a.id]));
  const team = new Map(teamState(agents, AG.allRuns()).map(x => [x.agent.id, x]));
  const starters = agents.length < MAX_AGENTS ? DEFAULT_AGENTS.filter(a => !names.has(a.name.toLowerCase()) && !names.has(a.id)) : [];
  const list = [
    ...matchAgents(m.query, agents).map(a => ({ name: a.name, a, sub: `${TEAM_WORD[team.get(a.id).state]} · ${LEVEL_SHORT[a.level]}` })),
    ...('me'.startsWith(m.query.trim()) ? [{ name: 'me', a: { name: 'Me', color: 'grey' }, sub: 'You do it' }] : []),
    ...matchAgents(m.query, starters).map(a => ({ name: a.name, a, add: true, sub: 'Adds it to your team' })),
  ];
  // The whole name is typed and nothing else fits: no list over what comes next.
  if (!list.length || (list.length === 1 && list[0].a.name.toLowerCase() === m.query.trim())) return;
  const el = document.createElement('div');
  el.className = 'wk-pick';
  el.setAttribute('role', 'listbox');
  el.innerHTML = list.map((x, i) => `<button type="button" role="option" tabindex="-1" data-i="${i}">${avatar(x.a)}<span class="n">${esc(x.a.name)}</span><span class="m">${esc(x.sub)}</span></button>`).join('');
  input.closest('.wk-add').append(el);
  el.style.top = `${input.offsetTop + input.offsetHeight + 4}px`;
  input.setAttribute('aria-expanded', 'true');
  pick = { input, el, list, from: m.from, query: m.query.trim(), i: Math.min(was, list.length - 1) };
  // pointerdown, so the field keeps the focus.
  el.addEventListener('pointerdown', e => { e.preventDefault(); const b = e.target.closest('[data-i]'); if (b) choose(+b.dataset.i); });
  mark();
}
const mark = () => pick.el.querySelectorAll('[data-i]').forEach((b, i) => { b.setAttribute('aria-selected', String(i === pick.i)); if (i === pick.i) b.scrollIntoView({ block: 'nearest' }); });
async function choose(i) {
  const { input, list, from } = pick;
  const x = list[i];
  const caret = input.selectionStart;
  const head = `${input.value.slice(0, from)}@${x.name} `;
  input.value = head + input.value.slice(caret).replace(/^ /, '');
  input.setSelectionRange(head.length, head.length);
  drafts.set(input.id, input.value);
  lastInput = Date.now();
  if (input.dataset.wk === 'add') input.closest('.wk-add').classList.add('hands');
  closePicker();
  if (x.add) await AR.saveAgents([...AG.agentList(), x.a]).catch(e => fail(e));
}

/* ---------- events ---------- */

const fail = e => ctx.toast(ctx.esc(e?.message || String(e)));
const rowOfEl = el => ctx.rowsNow().find(r => r.g.id === +el.closest('[data-gid]')?.dataset.gid);
const run = p => p.then(() => { lastInput = 0; ctx.renderBoardIfShown(); }, fail);

function onInput(e) {
  const el = fieldOf(e.target);
  if (!el) return;
  lastInput = Date.now();
  drafts.set(el.id, el.value);
  if (fields[el.dataset.wk]) { fields[el.dataset.wk].input(el); return; }
  if (el.dataset.wk === 'add') el.closest('.wk-add').classList.toggle('hands', hands(el.value));
  if (el.dataset.wk === 'add' || el.dataset.wk === 'edit') picker(el);
}
function onLeave(e) {
  const el = fieldOf(e.target);
  if (!el || !el.isConnected) return;
  if (pick?.input === el) closePicker();
}
/** Keys in a card's fields. In the capture phase, so the board's own keys never see them. */
function onKey(e) {
  const el = fieldOf(e.target);
  if (!el || e.isComposing) return;
  if (fields[el.dataset.wk]?.key(e, el)) { e.preventDefault(); e.stopPropagation(); return; }
  if (fields[el.dataset.wk] && e.key === 'Enter') { e.stopPropagation(); return; }
  // The whole name is typed already: Enter adds the to-do.
  if (pick?.input === el && e.key === 'Enter' && !pick.list[pick.i].add && pick.list[pick.i].name.toLowerCase() === pick.query) closePicker();
  if (pick?.input === el) {
    const n = pick.list.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); pick.i = (pick.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; mark(); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); choose(pick.i); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault(); e.stopPropagation();
    const act = { add: 'wk-add', edit: 'wk-save', reply: 'wk-reply', folder: 'wk-folder' }[el.dataset.wk];
    handleWorkAction(act, el, e, rowOfEl(el));
  } else if (e.key === 'Escape') {
    e.stopPropagation();
    if (el.dataset.wk === 'edit') { done(el.id); editingId = ''; ctx.renderBoardIfShown(); } else el.blur();
  }
}

/** The folder an agent would work in for this card, or ''. */
function folderOf(r, agent) {
  return WR.folderFor(itemOf(r), agent, AG.folderMap(), WR.repoOf(WR.contextOfTabs(r.g.tabs)));
}
function askFolder(r, todoId) {
  const id = r.g.id;
  needFolder.set(id, (needFolder.get(id) || new Set()).add(todoId));
  requestAnimationFrame(() => document.getElementById(`wkFolder-${id}`)?.focus());
}
/** Queue a to-do; asks for a folder first when none is known. native: the helper permission asked inside the click. */
async function startTodo(r, t, native, anyway = false) {
  const agent = AG.agentList().find(a => a.id === t.agentId);
  if (!agent) throw new Error(`${t.agentName} isn’t on your team any more. Edit the to-do and mention another agent.`);
  if (!(await native)) throw new Error(NATIVE_NO);
  const folder = folderOf(r, agent);
  if (!folder) { askFolder(r, t.id); return; }
  await WR.queueTodo(groupOf(r), t.id, { folder, anyway });
}

/** Add a to-do; an agent's starts by itself. ok: the helper permission asked inside the click. undo: when it can't be added. */
function addTodo(r, text, agent, ok, undo = () => {}) {
  const g = groupOf(r);
  const after = !!agent && afters.has(r.g.id);
  afters.delete(r.g.id);
  run((async () => {
    const allowed = !agent || await ok;
    const folder = agent ? folderOf(r, agent) : '';
    const item = await WR.addTodo(g, { text, agent, start: !allowed || (agent && !folder) ? 'later' : after ? 'after' : 'now', after, folder }).catch(err => { undo(); throw err; });
    if (!allowed) throw new Error(`Added, not started. ${NATIVE_NO}`);
    if (agent && !folder) askFolder(r, item.todos.at(-1).id);
  })());
}

/** data-act="wk-…" clicks (and Enter in a field). r: the board row. Returns true when handled. */
export function handleWorkAction(a, el, e, r) {
  if (a === 'wk-guide') { ctx.openSettings({ tab: 'guide', project: r ? itemOf(r)?.folder : '' }); return true; }
  if (a === 'wk-agent') {
    const mine = AG.allRuns().filter(x => x.agentId === el.dataset.agent);
    const x = mine.find(y => y.status === 'needs_you') || mine.find(y => LIVE.has(y.status));
    if (!x || !ctx.openRunCard(x.id)) ctx.toast(x ? 'Its card isn’t open right now.' : `${ctx.esc(AG.agentList().find(y => y.id === el.dataset.agent)?.name || 'It')} is ready. Open a card and type @ in its chat.`);
    return true;
  }
  if (!r) return false;
  const g = groupOf(r), item = itemOf(r);
  const tid = el.closest('[data-todo]')?.dataset.todo;
  const t = item?.todos.find(x => x.id === tid);
  const field = kind => document.getElementById(`${kind}-${tid || r.g.id}`);
  // The helper is reached through native messaging: ask for it inside the click, before any await.
  const native = () => AI.requestNativeAccess();
  switch (a) {
    case 'wk-quick': addTodo(r, '', AG.agentList().find(x => x.id === el.dataset.agent), native()); return true;
    case 'wk-add': {
      const input = field('wkAdd');
      const { text, agent } = parseTodo(input.value, AG.agentList());
      if (!text && !agent) { input.focus(); return true; }
      const typed = input.value;
      done(input.id); input.value = ''; closePicker();
      addTodo(r, text, agent, agent ? native() : null, () => drafts.set(input.id, typed));
      return true;
    }
    case 'wk-folder': {
      const input = field('wkFolder');
      const folder = input.value.trim();
      if (!folder) { input.focus(); return true; }
      const ok = native();
      const ids = [...(needFolder.get(r.g.id) || [])];
      needFolder.delete(r.g.id); done(input.id);
      run((async () => {
        await WR.setFolder(g, folder);
        if (!(await ok)) throw new Error(NATIVE_NO);
        for (const id of ids) if (item?.todos.some(x => x.id === id)) await WR.queueTodo(g, id, { folder });
      })());
      return true;
    }
    case 'wk-refolder': askFolder(r, ''); ctx.renderBoardIfShown(); return true;
  }
  if (!t) return false;
  switch (a) {
    case 'wk-chat': ctx.openChat(r, words(t)); return true;
    case 'wk-tick': run(WR.tickTodo(g, tid, t.state !== 'done')); return true;
    case 'wk-start': run(startTodo(r, t, native())); return true;
    case 'wk-anyway': run(startTodo(r, t, native(), true)); return true;
    case 'wk-unqueue': run(WR.unqueueTodo(g, tid)); return true;
    case 'wk-stop': if (t.runId) run(AR.stopRun(t.runId).then(() => ctx.toast(`Stopping ${ctx.esc(t.agentName)}…`))); return true;
    case 'wk-ok': run(WR.checkTodo(g, tid)); return true;
    case 'wk-more': replying.has(tid) ? replying.delete(tid) : replying.add(tid); ctx.renderBoardIfShown(); field('wkReply')?.focus(); return true;
    case 'wk-open': {
      if (isOpen(t)) { opened.delete(tid); if (t.runId) AG.fold(t.runId); } else opened.add(tid);
      ctx.renderBoardIfShown();
      return true;
    }
    case 'wk-remove':
      // Its run goes too, once Undo is past. A run without its to-do would only come back as a loose end.
      if (t.runId) leaving.add(t.runId), setTimeout(() => { leaving.delete(t.runId); const now = itemOf(r); if (now && !now.todos.some(x => x.runId === t.runId)) AG.forget(t.runId); }, 12000);
      run(WR.removeTodo(g, tid).then(() => ctx.toast('Removed the to-do.', () => WR.updateItem(g, i => { const l = i.todos.filter(x => x.id !== tid); l.splice(item.todos.indexOf(t), 0, t); return { ...i, todos: l }; })))); return true;
    case 'wk-edit':
      editingId = tid;
      drafts.set(`wkEdit-${tid}`, `${t.text}${t.agentId ? `${t.text ? ' ' : ''}@${t.agentName}` : ''}`);
      ctx.renderBoardIfShown(); field('wkEdit')?.focus();
      return true;
    case 'wk-unedit': done(`wkEdit-${tid}`); editingId = ''; ctx.renderBoardIfShown(); return true;
    case 'wk-save': {
      const input = field('wkEdit');
      const { text, agent } = parseTodo(input.value, AG.agentList());
      if (!text && !agent) { input.focus(); return true; }
      done(input.id); editingId = ''; closePicker();
      run(WR.rewriteTodo(g, tid, { text, agent }));
      return true;
    }
    case 'wk-reply': {
      const input = field('wkReply');
      const text = input.value.trim();
      if (!text) { input.focus(); return true; }
      const ok = native();
      run((async () => {
        if (!(await ok)) throw new Error(NATIVE_NO);
        const agent = AG.agentList().find(x => x.id === t.agentId);
        // Through the card's chat, so it shows there too; it may do what it could before.
        if (agent && sessionFor((await loadChats()).all[item.id], item, AG.allRuns(), agent.id)?.id === t.runId) await say(g, { text, agent, keep: true });
        else await AR.replyRun(t.runId, text);
        done(input.id); replying.delete(tid);
        ctx.toast(`${ctx.esc(t.agentName)} is back at it.`);
      })());
      return true;
    }
  }
  return false;
}

document.addEventListener('change', e => { if (e.target.matches?.('[data-wkafter]')) { const id = +e.target.dataset.wkafter; e.target.checked ? afters.add(id) : afters.delete(id); } });
