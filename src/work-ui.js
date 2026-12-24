// Work items on the board: the team strip on top, a card's status line, and the folder its agents work in.
// Also keeps what you type in a card through redraws (the chat's fields use it too).
// Rules: lib/work.js. Storage: lib/work-run.js. Agents and their runs: agents-ui.js.

import * as WR from './lib/work-run.js';
import { ITEMS_KEY, LINKS_KEY, findItem, teamState } from './lib/work.js';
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
    return `<button class="wk-agent st-${state}" data-act="wk-agent" data-agent="${esc(a.id)}" type="button" title="${esc(tip)}" aria-label="${esc(tip)}">${AG.avatar(a)}${state === 'ready' ? '' : `<span class="n">${esc(a.name)}</span><span class="s">${esc(word)}</span>`}</button>`;
  }).join('')}${ready ? `<span class="wk-ready">${ready} ready</span>` : ''}<button class="link wk-guide" data-act="wk-guide" type="button" title="What every agent reads: your instructions, what your tabs are for, project context and memory">Agent guide</button></section>`;
}

/* ---------- a card ---------- */

/** A card's one line on the board: who's on it or what waits for you. */
export function cardLine(r, resolve = '') {
  const say = AG.rowChip(r.name);
  return say ? `<div class="wk-line1">${say}${resolve}</div>` : '';
}

/** Where agents work, at the foot of the open card. */
export function folderLine(r) {
  const esc = ctx.esc, id = r.g.id, folder = itemOf(r)?.folder;
  if (!folder) return '';
  const key = `wkFolder-${id}`;
  if (moving.has(id)) return `<div class="wk-ask-folder"><label for="${key}">Which folder on this computer should agents work in?</label><div class="wk-line"><input type="text" id="${key}" data-wk="folder" list="wkFolders" spellcheck="false" value="${esc(drafts.get(key) ?? folder)}"><button class="btn sm primary" data-act="wk-folder" type="button">Use this folder</button></div>${folderOptions('wkFolders')}</div>`;
  return `<span class="wk-folder" title="${esc(folder)}">Agents work in <b>${esc(folder.split(/[\\/]/).filter(Boolean).at(-1) || folder)}</b> <button class="link" data-act="wk-refolder" type="button">Change</button> <button class="link" data-act="wk-guide" type="button" title="This project’s context and memory">Context</button></span>`;
}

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
    const mine = AG.allRuns().filter(x => x.agentId === el.dataset.agent);
    const x = mine.find(y => y.status === 'needs_you') || mine.find(y => LIVE.has(y.status));
    if (!x || !ctx.openRunCard(x.id)) ctx.toast(x ? 'Its card isn’t open right now.' : `${ctx.esc(AG.agentList().find(y => y.id === el.dataset.agent)?.name || 'It')} is ready. Open a card and type @ in its chat.`);
    return true;
  }
  if (!r) return false;
  const input = () => document.getElementById(`wkFolder-${r.g.id}`);
  if (a === 'wk-refolder') {
    moving.add(r.g.id);
    ctx.renderBoardIfShown();
    requestAnimationFrame(() => input()?.select());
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
