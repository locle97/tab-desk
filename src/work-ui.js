// Work items on the board: the team strip on top, a task's to-dos on its row, and on its open card the
// goal, the to-dos (type "@" to hand one to an agent) and the notes agents share.
// Rules: lib/work.js. Storage and the queue: lib/work-run.js. Agents and their runs: agents-ui.js.

import * as WR from './lib/work-run.js';
import { ITEMS_KEY, LINKS_KEY, MAX_GOAL, MAX_TEXT, findItem, parseTodo, mentionAt, matchAgents, waitReason, progressOf, toCheck, teamState } from './lib/work.js';
import { DEFAULT_AGENTS, MAX_AGENTS, MAX_TASK, LIVE, LEVEL_SHORT, STATUS_LABEL } from './lib/agents.js';
import * as AR from './lib/agent-runs.js';
import * as AI from './lib/ai.js';
import * as AG from './agents-ui.js';

let ctx = null;
let items = {};
let links = {};
const drafts = new Map();      // field id → what you typed and haven't saved
const starts = new Map();      // group id → 'now' | 'after' | 'later' for the next to-do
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
const itemOf = r => findItem(items, links, { id: r.g.id, name: r.name }, groups());
const groupOf = r => ({ id: r.g.id, name: r.name });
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
const done = id => { drafts.delete(id); lastInput = 0; };

/* ---------- the team strip ---------- */

const TEAM_WORD = { ready: 'Ready', working: 'Working', ask: 'Needs you' };
export function teamStrip() {
  const esc = ctx.esc;
  const team = teamState(AG.agentList(), AG.allRuns());
  if (!team.length) return '';
  return `<section class="wk-team" aria-label="Your agents"><span class="b-label">Your team</span>${team.map(({ agent: a, state, count }) => {
    const word = `${TEAM_WORD[state]}${count > 1 ? ` ×${count}` : ''}`;
    const tip = state === 'ready' ? `${a.name} is ready. Open a card and type @${a.name} in a to-do.` : `${a.name}: ${word}. Click to see the work.`;
    return `<button class="wk-agent st-${state}" data-act="wk-agent" data-agent="${esc(a.id)}" type="button" title="${esc(tip)}" style="--ac:var(--g-${esc(a.color)})">${avatar(a)}<span class="n">${esc(a.name)}</span><span class="s">${esc(word)}</span></button>`;
  }).join('')}</section>`;
}
const avatar = a => `<span class="wk-av" style="background:var(--g-${ctx.esc(a?.color || 'grey')})" aria-hidden="true">${ctx.esc((a?.name || '?').slice(0, 1).toUpperCase())}</span>`;
const agentOf = t => AG.agentList().find(a => a.id === t.agentId) || { name: t.agentName, color: 'grey' };

/* ---------- a to-do in words ---------- */

/** { cls, label, detail } of a to-do. */
function stateOf(item, t) {
  if (!t.agentId) return t.state === 'done' ? { cls: 'done', label: '' } : { cls: 'mine', label: '' };
  switch (t.state) {
    case 'queued': return { cls: 'wait', label: waitReason(items, AG.allRuns(), AG.agentList(), item, t)?.text || 'Starting soon' };
    case 'starting': return { cls: 'run', label: 'Starting…' };
    case 'working': { const r = runOf(t); return { cls: 'run', label: r?.now || 'Working…' }; }
    case 'ask': return { cls: 'ask', label: 'Needs you' };
    case 'done': return t.checked ? { cls: 'done', label: '' } : { cls: 'check', label: 'Done, to check' };
    case 'failed': return { cls: 'fail', label: 'Not done' };
    default: return { cls: 'open', label: 'Not started' };
  }
}
const runOf = t => AG.allRuns().find(r => r.id === t.runId);
const words = t => t.text || (t.agentId ? 'Its usual job on this card' : 'To-do');

/** A closed row's to-dos: how many are done, then the ones that matter most now. */
const ROW_TODOS = 3;
const RANK = { ask: 0, check: 1, fail: 2, run: 3, wait: 4, mine: 5, open: 6, done: 7 };
export function rowTodos(r) {
  const item = itemOf(r);
  if (!item?.todos.length) return '';
  const { done: n, total } = progressOf(item);
  // One agent you delegated to is on the row already, as its chip.
  if (total === 1 && item.todos[0].runId && !item.todos[0].queuedAt && item.todos[0].state !== 'done') return '';
  const esc = ctx.esc;
  const list = item.todos.map((t, i) => ({ t, i, s: stateOf(item, t) })).filter(x => x.s.cls !== 'done').sort((a, b) => RANK[a.s.cls] - RANK[b.s.cls] || a.i - b.i);
  const shown = list.slice(0, ROW_TODOS);
  return `<div class="wk-row"><div class="wk-prog" title="${n} of ${total} to-dos done"><span class="wk-bar"><i style="width:${Math.round(100 * n / total)}%"></i></span><span>${n}/${total}</span></div>
    ${shown.length ? `<ul>${shown.map(({ t, s }) => `<li class="st-${s.cls}" title="${esc(`${words(t)}${t.agentId ? ` (${t.agentName})` : ''}${s.label ? `\n${s.label}` : ''}${t.error ? `\n${t.error}` : ''}`)}"><span class="dot" aria-hidden="true"></span><span class="t">${esc(words(t))}</span>${t.agentId ? `<span class="who">@${esc(t.agentName)}</span>` : ''}</li>`).join('')}${list.length > shown.length ? `<li class="more">+ ${list.length - shown.length} more</li>` : ''}</ul>` : ''}</div>`;
}

/* ---------- the open card ---------- */

const START = { now: 'Start right away', after: 'After the to-do above', later: 'Don’t start yet' };
const DOT = '<span class="ai-spin" aria-hidden="true"></span>';

export function cardWork(r) {
  const esc = ctx.esc;
  const item = itemOf(r);
  const id = r.g.id;
  const todos = item?.todos || [];
  const { done: n, total } = progressOf(item);
  const val = (key, stored) => esc(drafts.has(key) ? drafts.get(key) : stored || '');
  const start = starts.get(id) || 'now';
  const notes = item?.notes || [];
  const folder = item?.folder || '';
  const asks = needFolder.get(id)?.size;
  return `<section class="wk" data-gid="${id}">
    <div><label class="b-label" for="wkGoal-${id}">Goal</label>
      <textarea class="wk-goal" id="wkGoal-${id}" data-wk="goal" rows="1" maxlength="${MAX_GOAL}" placeholder="What does finished look like? Every agent on this card reads it.">${val(`wkGoal-${id}`, item?.goal)}</textarea></div>
    <div><div class="b-label">To-dos${total ? ` · ${n} of ${total} done` : ''}</div>
      ${total ? `<ol class="wk-list">${todos.map((t, i) => todoLi(item, t, i)).join('')}</ol>` : ''}
      ${asks ? `<div class="wk-ask-folder"><label for="wkFolder-${id}"><b>Which folder on this computer should the agent work in?</b></label><div class="wk-line"><input type="text" id="wkFolder-${id}" data-wk="folder" list="wkFolders" spellcheck="false" placeholder="~/code/app" value="${val(`wkFolder-${id}`, folder)}"><button class="btn sm primary" data-act="wk-folder" type="button">Start</button></div></div>` : ''}
      <div class="wk-add"><div class="wk-line"><input type="text" id="wkAdd-${id}" data-wk="add" maxlength="${MAX_TEXT}" autocomplete="off" role="combobox" aria-expanded="false" aria-autocomplete="list" placeholder="Add a to-do. Type @ to hand it to an agent" aria-label="Add a to-do" value="${val(`wkAdd-${id}`)}">
        <select data-wkstart="${id}" aria-label="When it starts" title="When an agent’s to-do starts">${Object.entries(START).filter(([k]) => k !== 'after' || total).map(([k, v]) => `<option value="${k}"${k === start ? ' selected' : ''}>${v}</option>`).join('')}</select>
        <button class="btn sm" data-act="wk-add" type="button">Add</button></div></div>
      ${folder && !asks ? `<p class="wk-folder">Agents on this card work in <code>${esc(folder)}</code> <button class="link" data-act="wk-refolder" type="button">Change</button></p>` : ''}
      <datalist id="wkFolders">${[...new Set([...Object.values(AG.folderMap()), ...AG.agentList().map(a => a.folder)].filter(Boolean))].map(f => `<option value="${esc(f)}"></option>`).join('')}</datalist></div>
    ${notes.length ? `<details class="wk-notes"${openNotes.has(id) ? ' open' : ''}><summary data-act="wk-notes">What agents found · ${notes.length}</summary><ul>${[...notes].reverse().map(x => `<li><b>${esc(x.who)}</b> ${esc(x.text)}</li>`).join('')}</ul></details>` : ''}
  </section>`;
}
const openNotes = new Set();

function todoLi(item, t, i) {
  const esc = ctx.esc;
  const s = stateOf(item, t);
  const run = runOf(t);
  const busy = t.state === 'starting' || t.state === 'working';
  const btn = (act, label, title = '', cls = '') => `<button class="link${cls}" data-act="wk-${act}" type="button"${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
  if (editingId === t.id) {
    const key = `wkEdit-${t.id}`;
    return `<li class="wk-todo" data-todo="${t.id}"><div class="wk-add"><div class="wk-line"><input type="text" id="${key}" data-wk="edit" maxlength="${MAX_TEXT}" autocomplete="off" aria-label="Change this to-do" value="${esc(drafts.get(key) ?? '')}"><button class="btn sm" data-act="wk-save" type="button">Save</button>${btn('unedit', 'Cancel')}</div></div></li>`;
  }
  const acts = [];
  if (t.agentId) {
    if (t.state === 'open') acts.push(btn('start', 'Start'));
    if (t.state === 'queued') acts.push(waitReason(items, AG.allRuns(), AG.agentList(), item, t)?.why === 'full' ? '' : btn('anyway', 'Start anyway', 'Don’t wait. Agents that edit in one folder at the same time can get in each other’s way.'), btn('unqueue', 'Don’t start'));
    if (t.state === 'working') acts.push(btn('stop', 'Stop'));
    if (t.state === 'done' && !t.checked) acts.push(btn('ok', 'Looks right', 'You checked the result', ' wk-ok'));
    if ((t.state === 'done' || t.state === 'failed') && run && !LIVE.has(run.status)) acts.push(btn('more', t.state === 'done' ? 'Ask for more' : 'Tell it how to continue'));
    if (t.state === 'failed') acts.push(btn('start', 'Start again'));
    if (run) acts.push(btn('see', 'See the work', `${STATUS_LABEL[run.status] || ''}. Its steps and result, below`));
  }
  if (!busy) acts.push(btn('edit', 'Edit'), btn('remove', 'Remove'));
  const reply = run && (t.state === 'ask' || replying.has(t.id));
  const key = `wkReply-${t.id}`;
  const label = t.state === 'done' ? 'Done. Click to put it back' : 'Mark it done';
  return `<li class="wk-todo st-${s.cls}" data-todo="${t.id}">
    <button class="wk-box" data-act="wk-tick" type="button" role="checkbox" aria-checked="${t.state === 'done'}" aria-label="${esc(`${label}: ${words(t)}`)}" title="${busy ? 'An agent is on it' : label}"${busy ? ' disabled' : ''}>${busy ? DOT : t.state === 'done' ? '✓' : ''}</button>
    <div class="wk-body"><div class="wk-text"><span class="t">${esc(words(t))}</span>${t.agentId ? `<span class="wk-who" style="--ac:var(--g-${esc(agentOf(t).color)})">@${esc(t.agentName)}</span>` : ''}${t.after && i && ['open', 'queued'].includes(t.state) ? '<span class="wk-after" title="It starts once the to-do above is done">after the one above</span>' : ''}</div>
      ${s.label ? `<div class="wk-state">${esc(s.label)}</div>` : ''}
      ${t.error && ['ask', 'failed'].includes(t.state) ? `<p class="wk-said">${esc(t.error)}</p>` : t.state === 'done' && t.result ? `<p class="wk-said">${esc(t.result)}</p>` : ''}
      ${reply ? `<div class="wk-line"><input type="text" id="${key}" data-wk="reply" maxlength="${MAX_TASK}" placeholder="${t.state === 'ask' ? `Answer ${esc(t.agentName)}…` : `Tell ${esc(t.agentName)} what’s left…`}" aria-label="Reply to ${esc(t.agentName)}" value="${esc(drafts.get(key) ?? '')}"><button class="btn sm${t.state === 'ask' ? ' primary' : ''}" data-act="wk-reply" type="button">Send</button></div>` : ''}
      <div class="wk-acts">${acts.join('')}</div></div></li>`;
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
  if (!list.length) return;
  const el = document.createElement('div');
  el.className = 'wk-pick';
  el.setAttribute('role', 'listbox');
  el.innerHTML = list.map((x, i) => `<button type="button" role="option" tabindex="-1" data-i="${i}">${avatar(x.a)}<span class="n">${esc(x.a.name)}</span><span class="m">${esc(x.sub)}</span></button>`).join('');
  input.closest('.wk-add').append(el);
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
  if (el.dataset.wk === 'add' || el.dataset.wk === 'edit') picker(el);
}
function onLeave(e) {
  const el = fieldOf(e.target);
  if (!el || !el.isConnected) return;
  if (pick?.input === el) closePicker();
  if (el.dataset.wk === 'goal') saveGoal(el);
}
function saveGoal(el) {
  const r = rowOfEl(el);
  if (!r || !drafts.has(el.id)) return;
  const goal = el.value;
  done(el.id);
  if (goal.trim() !== (itemOf(r)?.goal || '')) WR.setGoal(groupOf(r), goal).catch(fail);
}
/** Keys in a card's fields. In the capture phase, so the board's own keys never see them. */
function onKey(e) {
  if (e.target.matches?.('[data-wkstart]')) return;
  const el = fieldOf(e.target);
  if (!el || e.isComposing) return;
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
    if (el.dataset.wk === 'goal') return el.blur();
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

/** data-act="wk-…" clicks (and Enter in a field). r: the board row. Returns true when handled. */
export function handleWorkAction(a, el, e, r) {
  if (a === 'wk-agent') {
    const mine = AG.allRuns().filter(x => x.agentId === el.dataset.agent);
    const x = mine.find(y => y.status === 'needs_you') || mine.find(y => LIVE.has(y.status));
    if (!x || !ctx.openRunCard(x.id)) ctx.toast(x ? 'Its card isn’t open right now.' : 'Ready. Open a card, add a to-do and type @ to hand it over.');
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
    case 'wk-notes': openNotes.has(r.g.id) ? openNotes.delete(r.g.id) : openNotes.add(r.g.id); return true;
    case 'wk-add': {
      const input = field('wkAdd');
      const { text, agent } = parseTodo(input.value, AG.agentList());
      if (!text && !agent) { input.focus(); return true; }
      const start = starts.get(r.g.id) || 'now';
      const ok = agent && start !== 'later' ? native() : null;
      const typed = input.value;
      done(input.id); input.value = ''; closePicker();
      run((async () => {
        const allowed = !ok || await ok;
        const folder = agent ? folderOf(r, agent) : '';
        const later = !allowed || (agent && !folder);
        const now = await WR.addTodo(g, { text, agent, start: later ? 'later' : start, folder }).catch(err => { drafts.set(input.id, typed); throw err; });
        const made = now.todos.at(-1);
        if (start === 'after' && later && agent) await WR.updateItem(g, i => ({ ...i, todos: i.todos.map(x => (x.id === made.id ? { ...x, after: true } : x)) }));
        if (!allowed) throw new Error(`Added, not started. ${NATIVE_NO}`);
        if (agent && !folder && start !== 'later') askFolder(r, made.id);
      })());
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
    case 'wk-tick': run(WR.tickTodo(g, tid, t.state !== 'done')); return true;
    case 'wk-start': run(startTodo(r, t, native())); return true;
    case 'wk-anyway': run(startTodo(r, t, native(), true)); return true;
    case 'wk-unqueue': run(WR.unqueueTodo(g, tid)); return true;
    case 'wk-stop': if (t.runId) run(AR.stopRun(t.runId).then(() => ctx.toast(`Stopping ${ctx.esc(t.agentName)}…`))); return true;
    case 'wk-ok': run(WR.checkTodo(g, tid)); return true;
    case 'wk-more': replying.has(tid) ? replying.delete(tid) : replying.add(tid); ctx.renderBoardIfShown(); field('wkReply')?.focus(); return true;
    case 'wk-see': AG.unfold(t.runId); ctx.renderBoardIfShown(); document.querySelector(`.ag-run[data-run="${t.runId}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return true;
    case 'wk-remove': run(WR.removeTodo(g, tid).then(() => ctx.toast('Removed the to-do.', () => WR.updateItem(g, i => { const l = i.todos.filter(x => x.id !== tid); l.splice(item.todos.indexOf(t), 0, t); return { ...i, todos: l }; })))); return true;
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
        await AR.replyRun(t.runId, text);
        done(input.id); replying.delete(tid);
        ctx.toast(`${ctx.esc(t.agentName)} is back at it.`);
      })());
      return true;
    }
  }
  return false;
}

document.addEventListener('change', e => { if (e.target.matches?.('[data-wkstart]')) starts.set(+e.target.dataset.wkstart, e.target.value); });
