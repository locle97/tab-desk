// Work items on the board: the team strip on top, a card's status line, and the folder its agents work in.
// Also keeps what you type in a card through redraws (the chat's fields use it too).
// Rules: lib/work.js. Storage: lib/work-run.js. Agents and their runs: agents-ui.js.

import * as AI from './lib/ai.js';
import * as WR from './lib/work-run.js';
import { ITEMS_KEY, LINKS_KEY, findItem, teamLine, treeIn } from './lib/work.js';
import { LIVE } from './lib/agents.js';
import * as AG from './agents-ui.js';

let ctx = null;
let items = {};
let links = {};
const drafts = new Map();      // field id → what you typed and haven't saved
const moving = new Set();       // groups whose folder you're changing
let lastInput = 0, composing = false, redraw = 0;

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
  document.addEventListener('compositionstart', e => { if (fieldOf(e.target)) composing = true; });
  document.addEventListener('compositionend', () => { composing = false; });
}

const groups = () => ctx.rowsNow().map(r => ({ id: r.g.id, name: r.name }));
export const itemOf = r => findItem(items, links, { id: r.g.id, name: r.name }, groups());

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
  });
}
/** What you typed in a field and haven't sent. */
export const draftOf = id => drafts.get(id) || '';
export const setDraft = (id, v) => { if (v) drafts.set(id, v); else drafts.delete(id); lastInput = 0; };
/** Fields another part of the card owns, by data-wk: { input(el), key(e, el) → handled }. */
export const fields = {};
export const folderOptions = id => `<datalist id="${id}">${[...new Set([...Object.values(AG.folderMap()), ...AG.agentList().map(a => a.folder)].filter(Boolean))].map(f => `<option value="${ctx.esc(f)}"></option>`).join('')}</datalist>`;

/* ---------- the team strip ---------- */

const TEAM_SAYS = { ask: ['needs you', 'on'], done: ['is done', 'with'], working: ['is working', 'on'] };
let readyOpen = false; // the ready agents are listed by name
/** One quiet line: who needs you, who is done and who works, and on what; the ready ones behind a button. */
export function teamStrip() {
  const esc = ctx.esc;
  const { busy, ready } = teamLine(AG.agentList(), AG.allRuns());
  if (!busy.length && !ready.length) return '';
  const pill = ({ agent: a, state, runs }) => {
    const [says, on] = TEAM_SAYS[state], cards = [...new Set(runs.map(x => x.group))];
    const where = cards.length === 1 ? cards[0] : `${cards.length} tasks`;
    return `<button class="wk-agent st-${state}" data-act="wk-agent" data-run="${esc(runs[0].id)}" type="button" title="${esc(`${a.name} ${says} ${on} ${cards.join(', ')}. Click to see the work.`)}">${AG.avatar(a)}<span class="t"><b>${esc(a.name)}</b> <span class="s">${says}</span> ${on} ${esc(where)}</span></button>`;
  };
  return `<section class="wk-team" aria-label="Your agents">${busy.map(pill).join('')}${ready.length ? `<button class="wk-ready" data-act="wk-ready" type="button" aria-expanded="${readyOpen}" title="${esc(ready.map(a => a.name).join(', '))}">${ready.length} ready${ctx.ICON.chev}</button>` : ''}${readyOpen ? ready.map(a => `<span class="wk-idle">${AG.avatar(a)}${esc(a.name)}</span>`).join('') : ''}<button class="link wk-guide" data-act="wk-guide" type="button" title="What every agent reads: your instructions, what your tabs are for, project context and memory">Agent guide</button></section>`;
}

/* ---------- a card ---------- */

/** A card's one line on the board: who's on it or what waits for you. */
export function cardLine(r, resolve = '') {
  const say = AG.rowChip(r.name);
  return say ? `<div class="wk-line1">${say}${resolve}</div>` : '';
}

/** Where agents work, at the foot of the open card: the repo and the branch of the card's worktree. Change has the rest. */
export function folderLine(r) {
  const esc = ctx.esc, id = r.g.id, item = itemOf(r), folder = placeOf(item);
  if (!folder) return '';
  const key = `wkFolder-${id}`, tree = treeIn(item, folder);
  if (moving.has(id)) return `<div class="wk-ask-folder"><label for="${key}">Which folder on this computer should agents work in?</label><div class="wk-line"><input type="text" id="${key}" data-wk="folder" list="wkFolders" spellcheck="false" value="${esc(drafts.get(key) ?? folder)}"><button class="btn sm primary" data-act="wk-folder" type="button">Use this folder</button></div>${folderOptions('wkFolders')}
    <label class="wk-tree"><input type="checkbox" data-act="wk-intree"${item.inFolder ? '' : ' checked'}><span>In a git worktree of its own<span class="s">Its agents work on a branch, apart from your folder and other cards. Off: right in your folder, where they see changes you haven’t committed. An agent starts a new session when you switch.</span></span></label>
    ${tree ? `<div class="wk-line"><button class="btn sm" data-act="wk-untree" type="button">Remove the worktree</button><span class="s">Its branch stays. Ignored files in it, such as a copied .env, are deleted.</span></div>` : ''}</div>`;
  const name = `<b>${esc(folder.split(/[\\/]/).filter(Boolean).at(-1) || folder)}</b>`;
  const where = tree ? `Agents work in ${name} on <code>worktree-${esc(tree)}</code>` : `Agents work ${item.inFolder ? 'right ' : ''}in ${name}`;
  return `<span class="wk-folder" title="${esc(tree ? `${folder}/.claude/worktrees/${tree}` : folder)}"><span class="at">${where}</span> <button class="link" data-act="wk-refolder" type="button">Change</button> <button class="link" data-act="wk-guide" type="button" title="What agents know about this project: its context and memory">Agent guide</button></span>`;
}
/** The folder a card's agents work in: its own, or where it has a worktree. */
const placeOf = item => item?.folder || Object.entries(item?.trees || {}).find(([, t]) => t)?.[0] || '';

/* ---------- events ---------- */

const fail = e => ctx.toast(ctx.esc(e?.message || String(e)));
const rowOfEl = el => ctx.rowsNow().find(r => r.g.id === +el.closest('[data-bgid]')?.dataset.bgid);

function onInput(e) {
  const el = fieldOf(e.target);
  if (!el) return;
  lastInput = Date.now();
  drafts.set(el.id, el.value);
  fields[el.dataset.wk]?.input(el);
}
/** Keys in a card's fields. In the capture phase, so the board's own keys never see them. */
function onKey(e) {
  const el = fieldOf(e.target);
  if (!el || e.isComposing) return;
  if (fields[el.dataset.wk]?.key(e, el)) { e.preventDefault(); e.stopPropagation(); return; }
  if (el.dataset.wk === 'folder' && (e.key === 'Enter' || e.key === 'Escape')) {
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Enter') handleWorkAction('wk-folder', el, e, rowOfEl(el));
    else stopMoving(rowOfEl(el));
  } else if (e.key === 'Enter') e.stopPropagation();
  else if (e.key === 'Escape') { e.stopPropagation(); el.blur(); }
}
function stopMoving(r) {
  moving.delete(r.g.id); setDraft(`wkFolder-${r.g.id}`, '');
  ctx.renderBoardIfShown();
}

/** data-act="wk-…" clicks (and Enter in a field). r: the board row. Returns true when handled. */
export function handleWorkAction(a, el, e, r) {
  if (a === 'wk-guide') { ctx.openSettings({ tab: 'guide', project: r ? itemOf(r)?.folder : '' }); return true; }
  if (a === 'wk-agent') {
    if (!ctx.openRunCard(el.dataset.run)) ctx.toast('Its card isn’t open right now.');
    return true;
  }
  if (a === 'wk-ready') { readyOpen = !readyOpen; ctx.renderMain(); document.querySelector('.wk-ready')?.focus({ preventScroll: true }); return true; }
  if (!r) return false;
  const input = () => document.getElementById(`wkFolder-${r.g.id}`);
  if (a === 'wk-refolder') {
    moving.add(r.g.id);
    ctx.renderBoardIfShown();
    requestAnimationFrame(() => input()?.select());
    return true;
  }
  if (a === 'wk-intree') {
    WR.setInFolder({ id: r.g.id, name: r.name }, !el.checked, { folder: placeOf(itemOf(r)) }).catch(fail);
    return true;
  }
  if (a === 'wk-untree') {
    const item = itemOf(r), folder = placeOf(item), tree = treeIn(item, folder);
    if (AG.allRuns().some(x => LIVE.has(x.status) && x.tree === tree)) { ctx.toast('An agent is working in it. Stop it first, or wait for it.'); return true; }
    AI.requestNativeAccess();
    el.disabled = true; el.textContent = 'Removing…';
    WR.dropTree(item, folder).then(branch => { stopMoving(r); ctx.toast(`Worktree removed. Its branch ${ctx.esc(branch)} stays.`); }, e => { ctx.renderBoardIfShown(); fail(e); });
    return true;
  }
  if (a === 'wk-folder') {
    const folder = input().value.trim();
    if (!folder) { input().focus(); return true; }
    WR.setFolder({ id: r.g.id, name: r.name }, folder).then(() => stopMoving(r), fail);
    return true;
  }
  return false;
}
