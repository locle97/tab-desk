// The board (dashboard and side panel): every tab group is a task on your line of stages.
// A row is the task name, its agents, its tabs in tab-strip order (click one to switch to it) and one
// main button: *Watch* (pick a part of its tab to watch for a change). A tab row carries what is about
// that tab: its PR or Actions run badge and its watchers. A task moves by dragging its row to any stage.
// Clicking a row opens its card, beside the board: its name, stage and ⋯ menu, its chat, and every tab with
// its own watchers (a watcher watches one tab), its pull request, and buttons to watch, move and close it.
// The same card opens from the sidebar, search, Alt+1–9 and the Cards view. Watching starts only when you press Watch.
// Stages and their rules: lib/lanes.js and lib/board.js. Watchers: lib/watch.js.
//
// Stored in chrome.storage.local (this device only), so every Tab Desk page shares it:
//   boardGroups:   { [group name]: { stage, placed, since, trail, seen } }
//   boardMeta:     { current: group name, enteredAt, lastActive }
//   boardLanes:    [stage, …] your stages from Settings › Stages; missing means the defaults
//   watchers:      see lib/watch.js

import {
  LANES, LANE_LABEL, LANE_COLOR, STAGE, setLanes, stageOf, isPlaced, canMove, moveKind, recordMove,
  leadTab, rowButtons, sortRows, changesSince, changesLine, awayFor, forgetOld, ageLabel, awayLabel,
  cardState, cardTabs, searchMoves,
} from './lib/board.js';
import { LANES_KEY, fillTemplate, safeLink } from './lib/lanes.js';
import * as W from './lib/watch.js';
import * as AI from './lib/ai.js';
import { pickElement } from './lib/picker.js';
import { readerFor, pagesLikePattern } from './lib/reading.js';
import { watchRuleFor, cleanPick } from './lib/ai-core.js';
import * as AG from './agents-ui.js';
import * as WK from './work-ui.js';
import * as CH from './chat-ui.js';
import * as CX from './context-ui.js';
import * as GD from './guide-ui.js';

const GROUPS_KEY = 'boardGroups';
const META_KEY = 'boardMeta';

let ctx = null;
let entries = {};
let meta = {};
let watchers = [];
let lastEvery = W.EVERY_DEFAULT;     // the "Check every" you last picked, the default for a new watcher
let access = false;
let rows = [];               // last drawn rows: { g, name, stage, lead, since, watchers, placed }
let openId = null;           // group id whose resume card is open
let selId = null;            // keyboard selection
let adding = null;           // { lane, value } while you name a new task
let naming = null;           // { id, value } while you rename a task on its card
const openPrs = new Set();    // tab ids whose pull request or run is unfolded on the card
let inboxOpen = null;        // group id whose card lists the Inbox, to add tabs from it
let back = null;             // { away, since, current } while the welcome-back strip shows
const lastNames = new Map();  // group id → the name it had at the last draw
const allTabsOpen = new Set(); // group ids whose closed row lists every tab, not just the first ones
let saveTimer = null;
const dirty = new Set();      // names changed here and not saved yet

/**
 * Load your stages and use them for the board. When another page saves a new setup, it is applied here
 * too and `onChange` redraws.
 */
export async function loadLanes(onChange) {
  try { applyLanes((await chrome.storage.local.get(LANES_KEY))[LANES_KEY]); } catch (e) { console.error('Stages failed to load', e); applyLanes(null); }
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch[LANES_KEY]) { applyLanes(ch[LANES_KEY].newValue); onChange?.(); }
  });
}
function applyLanes(raw) {
  setLanes(raw);
  let el = document.getElementById('laneColors');
  if (!el) { el = document.createElement('style'); el.id = 'laneColors'; document.head.append(el); }
  el.textContent = LANES.map(l => `.b-lane[data-lane="${l}"]{--lc:var(--g-${LANE_COLOR[l]})}`).join('\n');
}

export async function initBoard(c) {
  // Redraws wait while you type in a card (work-ui.js draws again once you pause).
  ctx = { ...c, renderBoardIfShown: () => { if (!WK.typing() && !editing() && !CH.hold()) c.renderBoardIfShown(); } };
  try {
    const got = await chrome.storage.local.get([GROUPS_KEY, META_KEY, W.WATCH_KEY, W.EVERY_KEY]);
    entries = forgetOld(got[GROUPS_KEY] || {});
    meta = got[META_KEY] || {};
    watchers = got[W.WATCH_KEY] || [];
    lastEvery = W.cleanEvery(got[W.EVERY_KEY]);
    access = await AI.hasPageAccess().catch(() => false);
  } catch (e) { console.error('Board storage failed to load', e); }
  const openCard = id => { views.set(id, 'chat'); if (openId !== id) toggleRow(id); else ctx.renderMain(); }; // on its chat, where the agent shows
  await AG.initAgents({ ...ctx, openCard }).catch(e => console.error('Agents failed to start', e));
  await GD.initGuide(ctx).catch(e => console.error('The agent guide failed to load', e));
  await WK.initWork({ ...ctx, rowsNow: () => rows, openRunCard }).catch(e => console.error('Work items failed to start', e));
  await CH.initChat({ ...ctx, rowsNow: () => rows }).catch(e => console.error('Chats failed to start', e));
  const chatView = r => { views.set(r.g.id, 'chat'); };
  await CX.initContext({
    ...ctx,
    discuss: (r, about) => { chatView(r); CH.attachPage(r, about); CH.compose(r); },
    openChat: (r, chatId, msgId) => { chatView(r); CH.showChat(r, chatId, msgId); },
  }).catch(e => console.error('The cards’ context failed to load', e));
  // Watchers that asked the AI (removed) are dropped (redrawn on the change).
  W.migrateWatchers().catch(e => console.error('Watchers failed to migrate', e));
  const away = awayFor(meta.lastActive);
  if (away) back = { away, since: meta.lastActive, current: meta.current };
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    // Another Tab Desk page saved: take its entries, keeping the ones changed here and not saved yet.
    if (ch[GROUPS_KEY]) entries = { ...(ch[GROUPS_KEY].newValue || {}), ...Object.fromEntries([...dirty].filter(n => entries[n]).map(n => [n, entries[n]])) };
    if (ch[META_KEY]) meta = { ...meta, ...(ch[META_KEY].newValue || {}) };
    if (ch[W.WATCH_KEY]) watchers = ch[W.WATCH_KEY].newValue || [];
    if (ch[W.EVERY_KEY]) lastEvery = W.cleanEvery(ch[W.EVERY_KEY].newValue);
    if ((ch[GROUPS_KEY] || ch[W.WATCH_KEY]) && !editing()) ctx.renderBoardIfShown();
  });
  // A click on the empty board closes the open card.
  document.addEventListener('click', e => {
    if (openId != null && e.target.isConnected && e.target.closest('.pane.dash') && !e.target.closest('.b-row, .card, .inbox-row, button, a, input, select')) toggleRow(openId);
  });
  WK.fields['new-task'] = {
    input: el => { if (adding) adding.value = el.value; },
    key: e => { if (e.key === 'Enter') addTask(); else if (e.key === 'Escape') cancelTask(); else return false; return true; },
  };
  WK.fields.name = {
    input: el => { if (naming) naming.value = el.value; },
    key: e => { if (e.key === 'Enter') endRename(true); else if (e.key === 'Escape') endRename(false); else return false; return true; },
  };
  // Leaving the name field saves it. A redraw takes the field away for a moment too: look again after it.
  document.addEventListener('focusout', e => {
    if (e.target.id === 'bName') setTimeout(() => { if (naming && document.activeElement?.id !== 'bName') endRename(true); });
  });
  chrome.permissions?.onAdded?.addListener(() => { AI.hasPageAccess().then(a => { access = a; }); });
  // Ages and "last check 1 min ago" move with time.
  setInterval(() => { if (!editing()) ctx.renderBoardIfShown(); }, 30 * 1000);
  noteActivity();
}

const editing = () => !!document.activeElement?.closest?.('.w-sheet, .ag-reply, .ag-sheet');
const entryOf = name => entries[name] || {};
function setEntry(name, e) { entries[name] = e; dirty.add(name); saveSoon(); }
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    // Merge with what other pages saved since, so two open pages don't undo each other's notes.
    let stored = {};
    try { stored = (await chrome.storage.local.get(GROUPS_KEY))[GROUPS_KEY] || {}; } catch {}
    const mine = Object.fromEntries([...dirty].filter(n => entries[n]).map(n => [n, entries[n]]));
    dirty.clear();
    entries = forgetOld({ ...stored, ...mine });
    chrome.storage.local.set({ [GROUPS_KEY]: entries }).catch(() => {});
  }, 300);
}
function saveMeta(patch) { meta = { ...meta, ...patch }; chrome.storage.local.set({ [META_KEY]: meta }).catch(() => {}); }

/** Something the person did (switched tabs, used the page). After a long gap, the board says what changed. */
let lastWrite = 0;
export function noteActivity() {
  const now = Date.now();
  const away = awayFor(meta.lastActive, now);
  if (away && !back) { back = { away, since: meta.lastActive, current: meta.current }; ctx.renderBoardIfShown(); }
  if (now - lastWrite > 30 * 1000 || away) { lastWrite = now; saveMeta({ lastActive: now }); }
  else meta.lastActive = now;
}

/** A tab became active: remember which group you are in, for the welcome-back strip. */
export function noteActiveTab(t, group) {
  noteActivity();
  if (!group || group.name === meta.current) return;
  saveMeta({ current: group.name, enteredAt: Date.now() });
}

/* ---------- rows ---------- */

const hhmm = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// A row shows its running watchers (blue) and the ones that settled and you haven't seen yet (looked at the tab, or dismissed)
// (green done, red failed, orange needs you, grey stopped), for a day.
const SETTLED_FOR = 24 * 3600 * 1000;
const shownOnRow = w => w.state === 'on' || (!w.seen && Date.now() - (w.lastCheck || w.created) < SETTLED_FOR);
const watchersOf = name => watchers.filter(w => w.group === name && shownOnRow(w)).sort((a, b) => (a.state === 'on') - (b.state === 'on'));
const urlOf = t => t.url || t.pendingUrl || '';

/** Work out every task's stage and row. */
function buildRows() {
  const now = Date.now();
  const out = [];
  const groups = ctx.model().groups;
  for (const g of groups) {
    // A renamed task stays in its stage.
    const was = lastNames.get(g.id);
    if (was && was !== g.name && entries[was] && !isPlaced(entryOf(g.name)) && !groups.some(x => x.name === was)) setEntry(g.name, { ...entries[was] });
    lastNames.set(g.id, g.name);
    const e = entryOf(g.name);
    if (!e.since) setEntry(g.name, { ...e, since: now, seen: now });
    else if (now - (e.seen || 0) > 60 * 60 * 1000) setEntry(g.name, { ...e, seen: now });
    out.push({ g, name: g.name, stage: stageOf(e), lead: leadTab(g.tabs), since: e.since || now, placed: isPlaced(e), watchers: watchersOf(g.name) });
  }
  return out;
}

/** Counts for the header: "3 watched · 1 agent working". */
export function boardCounts() {
  return {
    tasks: rows.filter(r => r.stage !== 'done').length,
    watched: new Set(watchers.filter(w => w.state === 'on').map(w => w.group)).size,
    agents: AG.workingCount(),
  };
}
export function countsHtml() {
  const { tasks, watched, agents } = boardCounts();
  const parts = [`${tasks} ${tasks === 1 ? 'task' : 'tasks'}`];
  if (watched) parts.push(`${watched} watched`);
  if (agents) parts.push(`${agents} ${agents === 1 ? 'agent' : 'agents'} working`);
  return parts.join(' · ');
}

/** Call before drawing the header, so its counts are current. */
export function prepareBoard() {
  rows = buildRows();
  if (openId != null && !rows.some(r => r.g.id === openId)) { openId = null; naming = null; full = false; }
}
/** Call before a redraw replaces the page: keeps your place in the card, and the field you're in. */
export function beforeDraw() { WK.keepFocus(); CH.keepPlace(openId); }

/** The id of the group whose card is open, or null. */
export const openCardId = () => openId;

/** Every task, for search: its stage, and what is going on with it in a word or two. */
const SAY = { ask: 'Needs you', done: 'Done', agent: 'Working', watch: 'Watching' };
export function tasksNow() {
  rows = buildRows();
  return rows.map(r => {
    const state = cardState(r.watchers, AG.openRunsOf(r.name));
    return { id: r.g.id, name: r.name, stage: r.stage, state, say: state === 'done' && !AG.openRunsOf(r.name).some(x => x.status === 'done' && !x.seen) ? 'Changed' : SAY[state] || LANE_LABEL[r.stage] };
  });
}
/** The moves a search offers ("webhook test" → Webhook retries to Test). */
export const movesFor = q => searchMoves(q, tasksNow(), [...LANES, 'done'].map(id => ({ id, label: LANE_LABEL[id] })));

/* ---------- drawing ---------- */

const agoText = at => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };

/** What a watcher watches, in a few words (its generated guide: the part, or the words it waits for). */
const watchWhat = w => (w.guide.length > 36 ? `${w.guide.slice(0, 34).trim()}…` : w.guide);
const W_STATE = { on: 'Watching', met: 'Changed', failed: 'Failed', needs_you: 'Needs you', stopped: 'Stopped' };
const W_ICON = { met: '✓', failed: '✕', needs_you: '!', stopped: '■' };
/** The open tab a watcher watches, in task row `r` (null when it's closed or left the group). */
const tabOfWatcher = (r, w) => r.g.tabs.find(t => W.watchesTab(w, t)) || null;
function watchTip(w, r) {
  const t = r ? tabOfWatcher(r, w) : null;
  const on = t ? `\nOn the tab: ${ctx.titleOf(t)}` : '\nIts tab is closed or left this group.';
  if (w.state !== 'on') return `${W_STATE[w.state] || w.state}${w.reason ? `: ${w.reason}` : ''}\nWatched: ${w.guide}${on}\nNo more checks. Click to watch again or dismiss.`;
  return `Watching: ${w.guide}${on}${w.repeat ? `\n${w.changes || 0} ${w.changes === 1 ? 'change' : 'changes'} so far` : ''}${w.lastCheck ? `\nLast check ${agoText(w.lastCheck)}${w.reason ? `: ${w.reason}` : ''}` : ''}${w.error ? `\nLast check failed: ${w.error}` : ''}\nClick to change or stop.`;
}
/** A watcher's dot: a blue pulse while it checks, else the colored mark of how it settled. */
const watchMark = w => (w.state === 'on' ? '<span class="pulse" aria-hidden="true"></span>' : `<span class="mark" aria-hidden="true">${W_ICON[w.state] || '■'}</span>`);
/** Watchers on a row whose tab was closed or left the group, as chips (two at most, then "+N"). The others sit on their tab. */
function watchChips(r) {
  const list = r.watchers.filter(w => !tabOfWatcher(r, w));
  if (!list.length) return '';
  const esc = ctx.esc;
  const chip = w => `<button class="b-watch st-${esc(w.state)}" data-act="b-watch" data-wid="${esc(w.id)}" type="button" title="${esc(watchTip(w, r))}">${watchMark(w)}${esc(watchWhat(w))}${w.state === 'on' ? (w.lastCheck ? `<span class="ago"> · ${agoText(w.lastCheck)}</span>` : '') : `<span class="ago"> · ${esc(W_STATE[w.state].toLowerCase())}${w.lastCheck ? ` ${agoText(w.lastCheck)}` : ''}</span>`}</button>`;
  const more = list.length > 2 ? `<button class="b-watch more" data-act="b-open" type="button" title="See every watcher on this task">+${list.length - 2}</button>` : '';
  return `<div class="b-watches">${list.slice(0, 2).map(chip).join('')}${more}</div>`;
}

/** A tab's watchers as small marks: a blue pulse while it checks, else how it settled. Click one to change it. */
function watchMarks(r, t) {
  const esc = ctx.esc;
  return r.watchers.filter(w => W.watchesTab(w, t)).map(w => `<button class="b-wmark st-${esc(w.state)}" data-act="b-watch" data-wid="${esc(w.id)}" type="button" title="${esc(watchTip(w, r))}" aria-label="${esc(w.state === 'on' ? `Watching ${watchWhat(w)}` : `${W_STATE[w.state]}: ${watchWhat(w)}`)}">${w.state === 'on' ? `${ctx.ICON.eye || ''}${watchMark(w)}` : `${watchMark(w)}<span>${esc(W_STATE[w.state].toLowerCase())}</span>`}</button>`).join('');
}
/** What is about one tab, at the end of its row: its watchers, then its PR or Actions run badge. */
const tabMarks = (r, t) => `${watchMarks(r, t)}${ctx.PRUI ? ctx.PRUI.tabBadgesHtml(t, { compact: ctx.PANEL }) : ''}`;

export const CARD_TABS = 3; // tabs a closed row shows before "+ N more"
/** The closed row's tabs: the first ones in tab-strip order (or all), each one click away, with its marks. */
function rowTabs(r) {
  const esc = ctx.esc;
  const list = cardTabs(r.g.tabs);
  if (!list.length) return '<p class="b-dim b-notabs">No tabs in this group.</p>';
  const all = allTabsOpen.has(r.g.id);
  const shown = all || list.length <= CARD_TABS + 1 ? list : list.slice(0, CARD_TABS);
  const hidden = list.slice(shown.length);
  const li = ({ t, same }) => {
    const url = urlOf(t);
    const marks = same.map(x => tabMarks(r, x)).join('');
    return `<li class="b-tabrow mini${t.active ? ' active' : ''}" data-tid="${t.id}"><button class="b-tab" data-act="b-tab" data-tid="${t.id}" type="button" title="Switch to this tab\n${esc(ctx.titleOf(t))}\n${esc(url)}">${ctx.fav ? ctx.fav(url) : ''}<span class="t">${esc(ctx.titleOf(t))}</span>${same.length > 1 ? `<span class="b-same" title="Open in ${same.length} tabs">×${same.length}</span>` : ''}</button>${marks ? `<span class="b-tmarks">${marks}</span>` : ''}</li>`;
  };
  // Tabs that "+ N more" hides still show what needs a look: their marks repeat on that line.
  const hiddenMarks = hidden.flatMap(x => x.same).map(t => tabMarks(r, t)).join('');
  const more = hidden.length
    ? `<li class="b-more-row"><button class="b-more" data-act="b-alltabs" type="button" aria-expanded="false">+ ${hidden.length} more ${hidden.length === 1 ? 'tab' : 'tabs'}</button>${hiddenMarks ? `<span class="b-tmarks">${hiddenMarks}</span>` : ''}</li>`
    : all && list.length > CARD_TABS + 1 ? '<li class="b-more-row"><button class="b-more" data-act="b-alltabs" type="button" aria-expanded="true">Show fewer</button></li>' : '';
  return `<ul class="b-tablist mini" aria-label="Tabs in ${esc(r.name)}">${shown.map(li).join('')}${more}</ul>`;
}

/* ---------- a new task ---------- */

/** The field for a new task's name, in the stage it goes to (or on its own, above the cards). */
export function newTaskForm(lane = null) {
  if (!adding || (lane && adding.lane !== lane)) return '';
  return `<div class="b-newtask"><input type="text" id="bNewTask" data-wk="new-task" maxlength="80" autocomplete="off" spellcheck="false" placeholder="Name the task" aria-label="Name of the new task" value="${ctx.esc(adding.value)}">
    <div><button class="btn sm primary" data-act="b-add-task" type="button">Add task</button><button class="btn sm ghost" data-act="b-add-cancel" type="button">Cancel</button></div></div>`;
}
/** Name a new task in a stage (the first one, unless you say which). */
export function startTask(lane = LANES[0]) {
  adding = { lane: LANES.includes(lane) ? lane : LANES[0], value: '' };
  ctx.showDashboard();
  const el = document.getElementById('bNewTask');
  el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  el?.focus({ preventScroll: true });
}
function cancelTask() { adding = null; ctx.renderMain(); }
/** Make the task, a group with one new tab in it (Chrome has no empty groups), and open its chat. */
export async function addTask(name = adding?.value, lane = adding?.lane || LANES[0]) {
  name = String(name || '').trim();
  if (!name) { document.getElementById('bNewTask')?.focus(); return; }
  // Stages and chats go by the group's name, so two open tasks can't share one.
  if (buildRows().some(r => r.name === name)) { ctx.toast(`You already have a task called “${ctx.esc(name)}”.`); return; }
  adding = null;
  setEntry(name, recordMove({}, lane, `Added to ${LANE_LABEL[lane]}`, Date.now()));
  const id = await ctx.newGroup(name);
  if (id == null) return;
  rows = buildRows();
  const r = rowOf(id);
  if (r) openChat(r);
}

/* ---------- the board ---------- */

export function renderBoard({ columns = false } = {}) {
  const ICON = ctx.ICON, esc = ctx.esc;
  const now = Date.now();
  let h = `<div class="board${columns ? ' cols' : ''}" id="board" style="--lanes:${LANES.length}">`;
  h += backStrip();
  h += WK.teamStrip();
  h += '<div class="b-lanes">';
  LANES.forEach(lane => {
    const list = sortRows(rows.filter(r => r.stage === lane));
    const s = STAGE[lane];
    h += `<section class="b-lane" data-lane="${lane}" data-who="${s.who}" data-lane-drop="${lane}" aria-label="${esc(s.label)}">
      <div class="b-lane-head" title="${s.who === 'agent' ? 'An agent works in this stage' : 'You work in this stage'}"><span class="b-lane-dot" aria-hidden="true"></span><span class="b-lane-name">${esc(s.label)}</span><span class="n" title="${list.length} ${list.length === 1 ? 'task' : 'tasks'}">${list.length || ''}</span><button class="icon-btn b-plus" data-act="b-new" data-to="${lane}" type="button" title="New task in ${esc(s.label)}" aria-label="New task in ${esc(s.label)}">${ICON.plus}</button></div>${newTaskForm(lane)}`;
    for (const r of list) {
      const running = r.watchers.filter(w => w.state === 'on').length;
      const btns = rowButtons(r.stage, { watching: running > 0 });
      const open = openId === r.g.id;
      const cs = cardState(r.watchers, AG.openRunsOf(r.name));
      h += `<div class="b-row${selId === r.g.id ? ' sel' : ''}${cs ? ` cs-${cs}` : ''}" data-bgid="${r.g.id}" draggable="true" tabindex="-1" role="button" aria-expanded="${open}" aria-label="${esc(r.name)}">
        <div class="b-main">
          <div class="b-name"><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><span class="nm">${esc(r.name)}</span><span class="b-age" title="In ${esc(s.label)} since ${esc(hhmm(r.since))}">${ageLabel(now - r.since)}</span></div>
          ${watchChips(r)}
          ${WK.cardLine(r, CH.resolveOnCard(r))}
        </div>
        <span class="b-btns">${AG.delegateButton({ compact: true })}${btns.map((b, i) => i).reverse().map(i => `<button class="b-act${i ? ' b-act2' : ''}${btns[i].action === 'watch' ? ' watch' : ''}${btns[i].on ? ' on' : ''}" data-act="b-btn" data-bi="${i}" type="button" title="${esc(buttonTip(btns[i], r))}${btns[i].action === 'watch' ? ' (W)' : ''}">${btns[i].action === 'watch' ? `${ctx.ICON.eye || ''}` : ''}${esc(btns[i].label)}${btns[i].on ? ` <span class="n">${running}</span>` : ''}</button>`).join('')}</span>
        ${rowTabs(r)}
      </div>`;
    }
    h += '</section>';
  });
  h += '</div>';
  const done = rows.filter(r => r.stage === 'done');
  h += `<div class="b-done" data-lane-drop="done">${done.length ? `<span class="b-done-head">${done.length} done</span>` : '<span class="b-done-head">Done · drag a task here when it’s finished</span>'}
    ${done.map(r => `<div class="b-done-row" data-bgid="${r.g.id}" draggable="true"><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><span class="nm">${esc(r.name)}</span><button class="link" data-act="b-move" data-to="${LANES.at(-1)}" type="button" title="Move it back to ${esc(LANE_LABEL[LANES.at(-1)])}. Or drag it to any stage.">Not done</button><button class="link" data-act="b-save-close" type="button" title="Save this group as a workspace and close its tabs">Save &amp; close</button></div>`).join('')}
  </div>`;
  return h + '</div>';
}

/** The open card, beside the board (over it when there's no room), or ''. */
export function cardHtml() {
  const open = openId != null && rows.find(r => r.g.id === openId);
  let h = '';
  if (open) { AG.markSeen(open.name); h = detail(open); keepScroll(); }
  shownId = openId;
  return h;
}

let seenAt = ''; // the open card and its stage at the last draw
/** After a draw: bring the open card's column into view when the card opened or changed stage. */
export function afterDraw() {
  const r = openId != null && rows.find(x => x.g.id === openId);
  const at = r ? `${openId}:${r.stage}` : '';
  if (at === seenAt) return;
  seenAt = at;
  if (r) reveal();
}
export function reveal() {
  const row = document.querySelector(`.b-row[data-bgid="${openId}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const box = row.closest('.board.cols .b-lanes'), lane = row.closest('.b-lane');
  if (box) box.scrollLeft = lane.offsetLeft - box.offsetLeft - Math.max(0, (box.clientWidth - lane.offsetWidth) / 2);
}

const CLOSE = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const views = new Map(); // group id → the part of the open card you're on: 'chat', 'tabs' or 'context'
let full = false;         // the open card takes the whole page
const MORE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const GROW = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"/></svg>';
let shownId = null; // the card the side panel showed at the last draw, so only a newly opened one slides in
/** A redraw keeps the open card where you scrolled it. */
function keepScroll() {
  const top = shownId === openId ? document.querySelector('.b-side')?.scrollTop || 0 : 0;
  if (top) queueMicrotask(() => { const n = document.querySelector('.b-side'); if (n) n.scrollTop = top; });
}

/** A tab's site, with the repo on GitHub. */
function siteOf(url) {
  try {
    const u = new URL(url), host = u.hostname.replace(/^www\./, '');
    const repo = host === 'github.com' && /^\/([^/]+\/[^/]+)/.exec(u.pathname)?.[1];
    return repo ? `${host}/${repo}` : host;
  } catch { return ''; }
}
/** The Inbox's tabs, to add to this task. */
function inboxPart(r) {
  const esc = ctx.esc, list = ctx.model().inbox;
  if (!list.length) return '';
  const open = inboxOpen === r.g.id;
  return `<div class="b-inbox"><button class="b-inbox-open" data-act="b-inbox" type="button" aria-expanded="${open}">${ctx.ICON.inbox}<span>Add tabs from the Inbox</span><span class="n">${list.length}</span>${ctx.ICON.chev}</button>
    ${open ? `<ul>${list.map(t => `<li data-tid="${t.id}">${ctx.fav(urlOf(t))}<span class="t" title="${esc(ctx.titleOf(t))}\n${esc(urlOf(t))}">${esc(ctx.titleOf(t))}</span><button class="btn sm" data-act="b-addtab" type="button" aria-label="Add ${esc(ctx.titleOf(t))}">Add</button></li>`).join('')}</ul>` : ''}</div>`;
}

/** The task's card, in a panel at the side of the board: its stage, its chat, every tab to jump to with its watchers. */
function detail(r) {
  const esc = ctx.esc;
  const s = STAGE[r.stage];
  const now = Date.now();
  // Tabs in tab strip order, as in Chrome: switching to one doesn't move it. Click one to switch to it.
  const tabs = [...r.g.tabs].sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
  // A watcher watches one tab, so it shows on that tab's row: what it looks for, how it's going, and
  // Change / Stop (or Watch again / Dismiss). Each tab has its own Watch button.
  // Long lines are cut with an ellipsis; hovering shows the whole text.
  const wLine = w => `${w.state === 'on' ? '' : `${W_STATE[w.state]}, no more checks. `}${w.checks} ${w.checks === 1 ? 'check' : 'checks'}${w.repeat ? `, ${w.changes || 0} ${w.changes === 1 ? 'change' : 'changes'}` : ''}${w.lastCheck ? `, last ${agoText(w.lastCheck)}` : ''}${w.reason ? `: ${w.reason}` : ''}${w.error && w.state === 'on' ? ` · ${w.error}` : ''}`;
  const wLi = (w, gone = false) => `<li class="st-${esc(w.state)}" data-wid="${esc(w.id)}">${watchMark(w)}<span class="b-w-text"><b title="Watching: ${esc(w.guide)}">${esc(watchWhat(w))}</b><span class="b-dim" title="${esc(wLine(w))}">${esc(wLine(w))}</span></span>
    ${w.state === 'on' ? `<button class="link" data-act="b-watch" data-wid="${esc(w.id)}" type="button">Change</button><button class="link" data-act="b-wstop" type="button">Stop</button>`
      : `${gone ? '' : '<button class="link" data-act="b-wresume" type="button" title="Start checking again, comparing from now">Watch again</button>'}<button class="link" data-act="b-wseen" type="button">Dismiss</button>`}</li>`;
  const tabLi = t => {
    const url = urlOf(t);
    const about = [siteOf(url), GD.aboutTab(url)].filter(Boolean).join(', ');
    const mine = r.watchers.filter(w => W.watchesTab(w, t));
    const running = mine.filter(w => w.state === 'on').length;
    const badges = ctx.PRUI ? ctx.PRUI.tabBadgesHtml(t, { compact: ctx.PANEL }) : '';
    const name = esc(ctx.titleOf(t)), more = openPrs.has(t.id);
    return `<li class="b-tabrow${mine.length ? ' watched' : ''}${t.active ? ' active' : ''}" data-tid="${t.id}" data-dtab="${t.id}" draggable="true"><div class="b-tabhead"><button class="b-tab" data-act="b-tab" data-tid="${t.id}" type="button" title="Switch to this tab\n${name}\n${esc(url)}">
      ${ctx.fav ? ctx.fav(url) : ''}<span class="b-tab-text"><span class="t">${name}</span>${about ? `<span class="b-about">${esc(about)}</span>` : ''}</span>
      ${t.active ? '<span class="live" title="The visible tab in its window"></span>' : ''}</button>
      ${badges ? `<span class="b-tmarks">${badges}<button class="b-prmore" data-act="b-prs" type="button" aria-expanded="${more}" title="${more ? 'Hide' : 'Show'} the checks and comments" aria-label="${more ? 'Hide' : 'Show'} the checks and comments of ${name}">${ctx.ICON.chev}</button></span>` : ''}
      <span class="b-tabacts"><button class="icon-btn b-tabwatch${running ? ' on' : ''}" data-act="b-watch" data-tid="${t.id}" type="button" title="Watch: pick a part of this tab, and get a notification when it changes${running ? ` (${running} running)` : ''}" aria-label="Watch ${name}">${ctx.ICON.eye}</button><button class="icon-btn b-tabmove" data-act="b-tabmove" type="button" title="Move to another task" aria-label="Move ${name} to another task">${ctx.ICON.move}</button><button class="icon-btn close" data-act="b-tabclose" type="button" title="Close this tab" aria-label="Close ${name}">${ctx.ICON.close}</button></span></div>
      ${badges && more ? `<div class="b-prs">${ctx.PRUI.detailHtml([t], { label: 'sr-only' })}</div>` : ''}
      ${mine.length ? `<ul class="b-wlist">${mine.map(wLi).join('')}</ul>` : ''}</li>`;
  };
  // Watchers whose tab was closed or moved to another group: shown once, so they can be dismissed.
  const lost = r.watchers.filter(w => !r.g.tabs.some(t => W.watchesTab(w, t)));
  const color = r.stage === 'done' ? 'green' : LANE_COLOR[r.stage];
  const view = views.get(r.g.id) || 'chat', kept = CX.contextOf(r);
  const wide = full && !ctx.PANEL;
  const seg = (key, label, n = 0) => `<button type="button" role="tab" data-act="b-view" data-view="${key}" aria-selected="${view === key}">${label}${n ? ` <span class="n">${n}</span>` : ''}</button>`;
  return `<aside class="b-detail v-${view}${wide ? ' full' : ''}${shownId === r.g.id ? '' : ' enter'}" data-bgid="${r.g.id}" data-lane="${r.stage}" aria-label="${esc(r.name)}">
    <header class="b-dhead">${naming?.id === r.g.id
    ? `<span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><input type="text" id="bName" data-wk="name" maxlength="80" autocomplete="off" spellcheck="false" aria-label="Task name" value="${esc(naming.value)}">`
    : `<h2><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><button class="nm" data-act="b-rename" type="button" title="${esc(r.name)}\nClick to rename">${esc(r.name)}</button></h2>`}
      <div class="b-place" style="--lc:var(--g-${esc(color)})"><select id="bplace-${r.g.id}" data-bplace="${r.g.id}" aria-label="Stage"${r.stage === 'done' ? '' : ` title="In ${esc(s.label)} for ${ageLabel(now - r.since)}"`}>${[...LANES, 'done'].map(l => `<option value="${l}"${l === r.stage ? ' selected' : ''}>${esc(LANE_LABEL[l])}</option>`).join('')}</select></div>
      <span class="grow"></span>
      <button class="icon-btn" data-act="b-menu" type="button" aria-haspopup="menu" title="Color, rename, save and close" aria-label="More for this task">${MORE}</button>
      ${ctx.PANEL ? '' : wide ? `${CH.chatLinks(r)}<button class="link" data-act="b-full" type="button">Back to the board</button>` : `<button class="icon-btn" data-act="b-full" type="button" title="Open as a full page" aria-label="Open as a full page">${GROW}</button>`}
      <button class="icon-btn" data-act="b-close" type="button" title="Close (Esc)" aria-label="Close">${CLOSE}</button></header>
    <div class="b-views"><div role="tablist" aria-label="Parts of this card">${seg('chat', 'Chat')}${seg('tabs', 'Tabs', tabs.length)}${seg('context', 'Context', kept.notes.length)}</div>${CH.chatLinks(r)}</div>
    ${CH.chatHtml(r)}
    <div class="b-side"><div class="b-part p-context${kept.now || kept.notes.length ? '' : ' none'}"><div class="b-label">Context</div>${CX.contextHtml(r, CH.chatsOf(r))}</div><div class="b-part p-tabs"><div class="b-label">Tabs</div>${tabs.length ? `<ul class="b-tablist">${tabs.map(tabLi).join('')}</ul>` : '<p class="b-dim">No tabs in this group.</p>'}
        ${inboxPart(r)}
        ${lost.length ? `<div class="b-lost"><div class="b-label">Its tab was closed</div><ul class="b-wlist">${lost.map(w => wLi(w, true)).join('')}</ul></div>` : ''}${AG.cardSection(r.name, new Set(CH.toldRuns(r)))}</div>
      <footer class="b-dfoot">${WK.folderLine(r)}<button class="link" data-act="ag-delegate" type="button" title="Pick the agent, model, folder and what it gets">Delegate with options</button></footer></div>
  </aside>`;
}

function backStrip() {
  if (!back) return '';
  const esc = ctx.esc;
  const changes = changesSince(entries, back.since);
  const cur = back.current && rows.find(r => r.name === back.current);
  return `<section class="b-back" aria-label="Welcome back">
    <div class="b-back-head"><strong>Welcome back. You were away ${esc(awayLabel(back.away))}.</strong><button class="link" data-act="b-back-x" type="button">Dismiss</button></div>
    <div class="b-back-changes">${esc(changesLine(changes))}</div>
    ${cur ? `<div class="b-back-note" data-bgid="${cur.g.id}"><div class="txt"><span class="grp">You were on ${esc(cur.name)}</span></div><button class="b-act" data-act="b-resume" type="button">Resume</button></div>` : ''}
  </section>`;
}

/* ---------- actions ---------- */

const rowOf = id => rows.find(r => r.g.id === id);

/** Move a task to any stage, or Done. */
export function setLane(id, to, label = '') {
  const r = rowOf(id);
  if (!r) return;
  const prev = entryOf(r.name);
  const kind = moveKind(r.stage, to);
  if (!kind) return;
  const text = label || (kind === 'back' ? `Sent back to ${LANE_LABEL[to]}` : `Moved to ${LANE_LABEL[to]}`);
  setEntry(r.name, recordMove(prev, to, text, Date.now()));
  if (to === 'done') openId = null;
  ctx.renderMain();
  ctx.toast(`${kind === 'back' ? 'Sent' : 'Moved'} ${ctx.esc(r.name)} ${kind === 'back' ? 'back ' : ''}to ${ctx.esc(LANE_LABEL[to])}`, async () => { setEntry(r.name, prev); ctx.renderMain(); });
}

/** Switch to the tab a row is about. */
function go(r, t = r?.lead) {
  if (!r || !t) return;
  saveMeta({ current: r.name, enteredAt: Date.now() });
  ctx.perform(() => ctx.A.activateTab(t));
}

/** Values a button's link or text can use. */
const buttonVars = r => ({ url: r.lead ? urlOf(r.lead) : '', title: r.lead ? ctx.titleOf(r.lead) : '', group: r.name, summary: '' });
function buttonTip(b, r) {
  if (b.action === 'watch') { const n = r.watchers.filter(w => w.state === 'on').length; return `Pick a part of ${r.lead ? `“${ctx.titleOf(r.lead)}”` : 'its tab'} to watch, and get a notification when it changes${n ? ` (${n} running)` : ''}`; }
  if (b.action === 'open') return `Switch to ${r.lead ? ctx.titleOf(r.lead) : r.name}`;
  if (b.action === 'openNext') return `Switch to the tab and move it to ${LANE_LABEL[b.to]}`;
  if (b.action === 'link') return `Open ${fillTemplate(b.arg, buttonVars(r), { link: true })}`;
  if (b.action === 'copy') return 'Copy to the clipboard';
  if (b.action === 'saveClose') return 'Save this group as a workspace and close its tabs';
  return b.label;
}

/** Run one of a row's buttons (0 is the main one). */
function runButton(r, i = 0) {
  const b = r && rowButtons(r.stage)[i];
  if (!b) return;
  selId = r.g.id;
  switch (b.action) {
    case 'watch': return quickWatch(r);
    case 'open': return go(r);
    case 'openNext': go(r); return setLane(r.g.id, b.to, b.label);
    case 'saveClose': return ctx.doSaveClose(r.g);
    case 'link': {
      const url = safeLink(fillTemplate(b.arg, buttonVars(r), { link: true }));
      if (!url) return ctx.toast('This button’s link isn’t a web address. Change it in Settings › Stages.');
      return chrome.tabs.create({ url, active: true }).catch(() => ctx.toast('Couldn’t open the link.'));
    }
    case 'copy': {
      const text = fillTemplate(b.arg, buttonVars(r));
      return navigator.clipboard.writeText(text).then(() => ctx.toast('Copied'), () => ctx.toast('Couldn’t copy to the clipboard.'));
    }
  }
}

/* ---------- watch a task ---------- */

/** The Delegate sheet for the task holding tab `tabId` (right-click a tab › Write a task…, or an agent with no folder yet). Returns false when no task holds it. */
function openDelegateForTab(tabId, preset = '') {
  rows = buildRows();
  if (AG.openDelegateForTab(tabId, rows, preset)) return true;
  // The right-click menu may have just put the tab in a new group: look again once the page has it.
  setTimeout(() => { rows = buildRows(); if (!AG.openDelegateForTab(tabId, rows, preset)) ctx.toast('Put this tab in a group to delegate a task on it.'); }, 800);
  return true;
}

/** Right-click a tab in Tab Desk: Delegate this tab to › an agent. */
export function tabMenu(tabId, x, y) {
  AG.openTabMenu(tabId, x, y, { openSheet: (id, agent = '') => openDelegateForTab(id, agent) });
}

/** Open the card of the task an agent run works on (a notification click). */
export function openRunCard(runId) {
  if (!rows.length) rows = buildRows();
  const run = AG.allRuns().find(x => x.id === runId);
  const r = run && rows.find(x => x.name === run.group);
  if (!r) return false;
  AG.unfold(runId);
  // Runs from before cards had a chat are under its tabs.
  views.set(r.g.id, CH.toldRuns(r).includes(runId) ? 'chat' : 'tabs');
  CH.showRun(r, runId);
  if (openId !== r.g.id) toggleRow(r.g.id); else ctx.renderBoardIfShown();
  requestAnimationFrame(() => document.querySelector(`.ag-run[data-run="${runId}"]`)?.scrollIntoView({ block: 'nearest' }));
  return true;
}

/** Ask for page access when it isn't granted yet. Call it inside the click, before any other await. */
async function ensureAccess(why) {
  if (access) return true;
  const ok = await chrome.permissions.request({ origins: AI.PAGE_ORIGINS }).catch(() => false);
  if (!ok) { ctx.toast(why); return false; }
  access = true;
  return true;
}

/**
 * Pick a part of tab `t` (the picker brings it to the front), then come back to Tab Desk (the side panel
 * stays open by itself). Returns { pick } (pick is null for the whole page), or null when you cancelled
 * or it couldn't be picked (a toast says why).
 */
async function pickOn(t) {
  if (t.discarded || t.status === 'unloaded') { ctx.toast('That tab is asleep. Open it once, then watch it.'); return null; }
  const me = await chrome.tabs.getCurrent().catch(() => null);
  let got = null, failed = false;
  try { got = await pickElement(t); } catch { failed = true; }
  if (me) { await chrome.tabs.update(me.id, { active: true }).catch(() => {}); await chrome.windows.update(me.windowId, { focused: true }).catch(() => {}); }
  if (failed) { ctx.toast('Tab Desk can’t read that page (Chrome keeps some pages closed to extensions).'); return null; }
  if (!got) return null;
  if (got.whole) return { pick: null };
  const pick = cleanPick(got);
  if (!pick) { ctx.toast('Tab Desk couldn’t make a way to find that part again. Try the part around it (↑).'); return null; }
  return { pick };
}

/**
 * The Watch button: pick the part of the tab to watch, and it's watched. One click on Watch, one on the
 * part: it checks as often as you last picked, notifies you when the part changes, then stops (gives up
 * after 4 hours). The toast has Options (the Watch sheet for this watcher) and Undo.
 */
async function quickWatch(r, t = r?.lead || r?.g.tabs[0]) {
  if (!r || !t) return;
  if (!(await ensureAccess('Watching reads the page of the tab. Allow page access to watch it.'))) return;
  const got = await pickOn(t);
  if (!got) return;
  const w = await W.startWatcher({ pick: got.pick, group: r.name, groupId: r.g.id, tabId: t.id, url: urlOf(t), every: lastEvery, notify: true });
  const esc = ctx.esc;
  ctx.toast(`Watching ${got.pick ? `<b>${esc(got.pick.label)}</b>` : 'the page'} on “${esc(ctx.titleOf(t))}”. You’ll get a notification when it changes.`,
    () => W.removeWatcher(w.id),
    { label: 'Options', run: () => { const row = rows.find(x => x.name === r.name) || r; openWatch(row, watchers.find(x => x.id === w.id) || w); } });
}

/**
 * The Watch sheet: change a watcher, or start a settled one again: the part it reads, the tab, words to wait for, what counts, how often, when to give up, notify and repeat.
 */
function openWatch(r, w) {
  const esc = ctx.esc;
  const settled = w.state !== 'on';
  // The tab: the watcher's own, else the task's most recently used tab.
  const tab = tabOfWatcher(r, w) || r.lead || r.g.tabs[0];
  const every = w.every || lastEvery;
  const giveUp = W.giveUpOf(w);
  const fmt = sec => (sec >= 3600 ? `${sec / 3600} hour${sec === 3600 ? '' : 's'}` : sec >= 60 ? `${sec / 60} min` : `${sec} s`);
  const others = r.watchers.filter(x => x !== w && x.state === 'on' && W.watchesTab(x, tab));
  const title = settled ? 'Watch again:' : 'Change a watcher on';
  const tabName = tab ? ctx.titleOf(tab) : r.name;
  const outcome = settled ? `<p class="w-result st-${esc(w.state)}"><span class="mark" aria-hidden="true">${W_ICON[w.state] || '■'}</span><span><b>${esc(W_STATE[w.state] || w.state)}</b>${w.lastCheck ? ` ${agoText(w.lastCheck)}` : ''}${w.reason ? `: ${esc(w.reason)}` : ''} It checks no more until you start it again.</span></p>` : '';
  const othersLine = others.length ? ` ${others.length} other ${others.length === 1 ? 'watcher keeps' : 'watchers keep'} running on this tab.` : '';
  ctx.openModal(`<div class="dialog-head"><h2>${title} “${esc(tabName)}”</h2><p>A tab in ${esc(r.name)}. Tab Desk compares the text at every check and notifies you when it changes. No AI.${othersLine}</p></div>
    <div class="dialog-body w-sheet">
      ${outcome}
      ${access ? '' : '<p class="w-warn">Watching reads the page of this tab. Allow page access in Settings › General › Privacy first.</p>'}
      <div class="w-field"><span class="w-label">What it reads</span><div id="wRead" class="w-read" aria-live="polite"></div></div>
      ${r.g.tabs.length > 1 ? `<div class="w-field"><span class="w-label">Watch this tab</span><div class="w-tabs" role="radiogroup">${r.g.tabs.map(t => `<label><input type="radio" name="wTab" data-tid="${t.id}" ${t === tab ? 'checked' : ''}><span>${esc(ctx.titleOf(t))}</span></label>`).join('')}</div><span class="w-hint">One watcher watches one tab. To watch another tab too, press Watch on its row.</span></div>` : ''}
      <label class="w-field"><span class="w-label">Only when it says <span class="w-opt">(optional)</span></span><input id="wMatch" type="text" maxlength="${W.MAX_MATCH}" value="${esc(w.match || '')}" placeholder="For example: Merged, Ready, 0 failing">
        <span class="w-hint">Empty: notify on any change to the text it reads. With words: notify once the text says them (case doesn’t matter).</span></label>
      <div class="w-field"><span class="w-label">What counts</span>
        <label class="w-check"><input type="checkbox" id="wIgnoreNum" ${w.ignoreNumbers ? 'checked' : ''}><span>Ignore numbers and times (a clock, “5 min ago”, a counter)</span></label></div>
      <div class="w-grid">
        <div class="w-field"><span class="w-label">Check every</span><div class="w-seg" id="wEvery">${W.EVERY.map(x => `<button type="button" data-v="${x}" aria-pressed="${x === every}">${fmt(x)}</button>`).join('')}</div></div>
        <label class="w-field"><span class="w-label">Give up after</span><select id="wGiveUp">${W.GIVE_UP.map(x => `<option value="${x}"${x === giveUp ? ' selected' : ''}>${x ? fmt(x) : 'Never'}</option>`).join('')}</select></label>
      </div>
      <div class="w-field"><span class="w-label">When it changes</span>
        <label class="w-check"><input type="checkbox" id="wNotify" ${w.notify ? 'checked' : ''}><span>Notify me (a Chrome notification, even with Tab Desk closed)</span></label>
        <label class="w-check"><input type="checkbox" id="wRepeat" ${w.repeat ? 'checked' : ''}><span>Keep watching after a change (notify me on every change)</span></label>
      </div>
      ${!settled ? `<p class="w-hint">Watching since ${esc(hhmm(w.since || w.created))} · ${w.checks} ${w.checks === 1 ? 'check' : 'checks'}${w.lastCheck ? ` · last ${agoText(w.lastCheck)}` : ''}${w.reason ? ` · “${esc(w.reason)}”` : ''}${w.error ? ` · ${esc(w.error)}` : ''}</p>` : ''}
    </div>
    <div class="dialog-foot">${settled ? '<button class="btn" data-m="wseen" type="button">Dismiss</button><span class="grow"></span>' : '<button class="btn" data-m="wstop" type="button">Stop watching</button><span class="grow"></span>'}<button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">${settled ? 'Watch again' : 'Update'}</button></div>`,
  box => {
    const $b = q => box.querySelector(q);
    // What the watcher reads (reading.js): the part you picked, else the part saved on your page rule
    // for pages like this, else a built-in reader, else the whole page.
    let picked = w.pick ? cleanPick(w.pick) : null;
    let pickNew = false;
    let settings = null;
    const curTab = () => r.g.tabs.find(x => x.id === +(box.querySelector('[data-tid]:checked')?.dataset.tid ?? tab?.id)) || tab;
    const renderRead = () => {
      const t = curTab();
      const url = t ? urlOf(t) : '';
      const rule = settings ? watchRuleFor(settings, url) : null;
      const reader = readerFor(url);
      const like = pagesLikePattern(url);
      let line, btns;
      if (picked) {
        line = `Only the part you picked: <b>${esc(picked.label)}</b>.`;
        btns = '<button class="link" type="button" data-rd="pick">Pick again</button> · <button class="link" type="button" data-rd="clear">Read the whole page</button>';
      } else if (rule?.pick) {
        line = `The part saved for pages like <code>${esc(rule.pickPattern)}</code>: <b>${esc(rule.pick.label)}</b>.`;
        btns = '<button class="link" type="button" data-rd="pick">Pick another part for this watcher</button>';
      } else if (reader) {
        line = `The ${esc(reader.name)} reader: ${esc(reader.what)}. If those parts aren’t on the page, the whole page.`;
        btns = '<button class="link" type="button" data-rd="pick">Pick a part instead</button>';
      } else {
        line = 'The whole page.';
        btns = '<button class="link" type="button" data-rd="pick">Pick a part of the page</button>';
      }
      const lost = !settled && w.pickLost && picked && !pickNew ? '<p class="w-warn">The part you picked wasn’t on the page at the last check. Pick it again.</p>' : '';
      const save = picked && pickNew && like ? `<label class="w-check"><input type="checkbox" id="wPickRule"><span>Use this part for every watcher on pages like <code>${esc(like)}</code></span></label>` : '';
      $b('#wRead').innerHTML = `${lost}<span class="w-hint w-read-line">${line}</span><span class="w-hint">${btns}</span>${save}`;
      $b('#wRead').querySelectorAll('[data-rd]').forEach(b => b.onclick = () => (b.dataset.rd === 'clear' ? (picked = null, pickNew = false, renderRead()) : startPick()));
    };
    const startPick = async () => {
      const t = curTab();
      if (!t) return;
      if (!(await ensureAccess('Picking a part reads the page. Allow page access first.'))) return;
      $b('#wRead').innerHTML = `<span class="w-hint">Click the part to watch on “${esc(ctx.titleOf(t))}”. Esc cancels.</span>`;
      const got = await pickOn(t);
      if (got) { picked = got.pick; pickNew = !!got.pick; }
      renderRead();
    };
    AI.getSettings().then(st => { settings = st; renderRead(); }).catch(() => renderRead());
    renderRead();
    // The heading names the tab you pick.
    box.querySelectorAll('input[name=wTab]').forEach(x => x.onchange = () => {
      const t = r.g.tabs.find(y => y.id === +x.dataset.tid);
      if (t) box.querySelector('.dialog-head h2').textContent = `${title} “${ctx.titleOf(t)}”`;
      // A picked part belongs to its page.
      picked = null; pickNew = false; renderRead();
    });
    box.querySelectorAll('#wEvery button').forEach(b => b.onclick = () => box.querySelectorAll('#wEvery button').forEach(x => x.setAttribute('aria-pressed', String(x === b))));
    $b('[data-m=cancel]').onclick = () => ctx.closeModal();
    if (!settled) $b('[data-m=wstop]').onclick = async () => { await W.stopWatcher(w.id); ctx.closeModal(); ctx.toast(`Stopped watching “${esc(tabName)}”`); };
    if (settled) $b('[data-m=wseen]').onclick = async () => { await W.updateWatcher(w.id, { seen: true }); ctx.closeModal(); };
    $b('[data-m=ok]').onclick = async () => {
      const tid = +(box.querySelector('[data-tid]:checked')?.dataset.tid ?? tab?.id);
      const t = r.g.tabs.find(x => x.id === tid);
      if (!t) { ctx.toast('That tab is gone. Pick another one.'); return; }
      if (!(await ensureAccess('Watching needs page access to read the tab.'))) return;
      const every = W.cleanEvery($b('#wEvery [aria-pressed=true]')?.dataset.v);
      // Remember it: the next Watch and the right-click watch check as often.
      if (every !== lastEvery) { lastEvery = every; W.saveLastEvery(every).catch(e => console.error('Saving the check interval failed', e)); }
      // Keep the picked part on your page rule for pages like this one (Settings › AI › Sites and pages).
      if (picked && pickNew && $b('#wPickRule')?.checked) {
        const pattern = pagesLikePattern(urlOf(t));
        const st = await AI.getSettings();
        const rules = st.rules.some(x => x.pattern === pattern) ? st.rules.map(x => (x.pattern === pattern ? { ...x, pick: picked } : x)) : [...st.rules, { pattern, instructions: '', pick: picked }];
        await AI.saveSettings({ rules });
      }
      await W.startWatcher({
        replaces: w.id, pick: picked, match: $b('#wMatch').value, ignoreNumbers: $b('#wIgnoreNum').checked, repeat: $b('#wRepeat').checked,
        group: r.name, groupId: r.g.id, tabId: t.id, url: urlOf(t), every, giveUp: +$b('#wGiveUp').value, notify: $b('#wNotify').checked,
      });
      ctx.closeModal();
      ctx.toast(settled ? `Watching “${esc(ctx.titleOf(t))}” again.` : 'Watcher updated.');
    };
  });
}

/** data-act="b-…" clicks from dashboard.js. Returns true when handled. */
export function handleBoardAction(a, el, e) {
  const id = +(el.closest('[data-bgid]')?.dataset.bgid ?? NaN);
  const r = rowOf(id);
  if (a.startsWith('wk-')) { if (r) selId = id; return WK.handleWorkAction(a, el, e, r); }
  if (a.startsWith('ch-')) { if (r) selId = id; return CH.handleChatAction(a, el, e, r); }
  if (a === 'cx-show') { if (r) { selId = id; views.set(id, 'context'); CX.showNote(el.dataset.note); ctx.renderMain(); } return true; }
  if (a.startsWith('cx-')) { if (r) selId = id; return CX.handleContextAction(a, el, r); }
  if (a === 'md-copy') { CH.copy(el.closest('.md-code').querySelector('code').innerText, el); return true; }
  if (a.startsWith('ag-')) { if (r) selId = id; return AG.handleAgentAction(a, el, e, r); }
  switch (a) {
    case 'b-btn': e.stopPropagation(); return runButton(r, +el.dataset.bi || 0), true;
    case 'b-move': return setLane(id, el.dataset.to, el.textContent.trim()), true;
    case 'b-watch': {
      e.stopPropagation();
      if (!r) return true;
      // A watcher's chip or Change: its sheet. A tab's Watch button: pick a part of that tab.
      const w = el.dataset.wid ? watchers.find(x => x.id === el.dataset.wid) : null;
      if (w) return openWatch(r, w), true;
      selId = id;
      return quickWatch(r, r.g.tabs.find(t => t.id === +el.dataset.tid)), true;
    }
    case 'b-wstop': { const wid = el.closest('[data-wid]')?.dataset.wid; if (wid) W.stopWatcher(wid).then(() => ctx.toast('Stopped watching.')); return true; }
    case 'b-close': if (openId != null) toggleRow(openId); return true;
    case 'b-view': views.set(id, el.dataset.view); ctx.renderMain(); return true;
    case 'b-full': full = !full; ctx.renderMain(); return true;
    case 'b-chat': e.stopPropagation(); if (r) openChat(r); return true;
    case 'b-open': e.stopPropagation(); if (el.dataset.view) { views.set(id, el.dataset.view); if (openId === id) ctx.renderMain(); } if (openId !== id) toggleRow(id); return true;
    case 'b-tab': { e.stopPropagation(); const t = r?.g.tabs.find(x => x.id === +el.dataset.tid); if (t) { selId = id; go(r, t); W.markTabSeen(t); } return true; }
    case 'b-alltabs': e.stopPropagation(); allTabsOpen.has(id) ? allTabsOpen.delete(id) : allTabsOpen.add(id); ctx.renderMain(); return true;
    case 'b-wresume': { e.stopPropagation(); const wid = el.closest('[data-wid]')?.dataset.wid; if (wid) W.resumeWatcher(wid).then(x => x && ctx.toast(`Watching ${ctx.esc(x.group)} again.`)); return true; }
    case 'b-wseen': { const wid = el.closest('[data-wid]')?.dataset.wid; if (wid) W.updateWatcher(wid, { seen: true }); return true; }
    case 'b-new': startTask(el.dataset.to); return true;
    case 'b-add-task': addTask(); return true;
    case 'b-add-cancel': cancelTask(); return true;
    case 'b-rename': if (r) startRename(id); return true;
    case 'b-menu': e.stopPropagation(); if (r) ctx.groupMenu(el, r.g); return true;
    case 'b-prs': { const t = +el.closest('[data-tid]').dataset.tid; openPrs.has(t) ? openPrs.delete(t) : openPrs.add(t); ctx.renderMain(); refocus('b-prs', t); return true; }
    case 'b-tabmove': e.stopPropagation(); ctx.moveMenu(el, [+el.closest('[data-tid]').dataset.tid]); return true;
    case 'b-tabclose': ctx.doCloseTabs([+el.closest('[data-tid]').dataset.tid]); return true;
    case 'b-inbox': inboxOpen = inboxOpen === id ? null : id; ctx.renderMain(); refocus('b-inbox'); return true;
    case 'b-addtab': if (r) ctx.doMove([+el.closest('[data-tid]').dataset.tid], id); return true;
    case 'b-save-close': return r && ctx.doSaveClose(r.g), true;
    case 'b-resume': { back = null; if (r) go(r); else ctx.renderMain(); return true; }
    case 'b-back-x': back = null; ctx.renderMain(); return true;
  }
  return false;
}

/** Back on the button you pressed, after a redraw. */
const refocus = (act, tid = null) => document.querySelector(`.b-detail ${tid == null ? '' : `[data-tid="${tid}"] `}[data-act="${act}"]`)?.focus({ preventScroll: true });

/* ---------- its name ---------- */

function startRename(id) {
  const r = rowOf(id);
  if (!r) return;
  naming = { id, value: r.g.title };
  ctx.renderMain();
  const el = document.getElementById('bName');
  el?.focus({ preventScroll: true });
  el?.select();
}
function endRename(keep) {
  const { id, value } = naming || {}, r = rowOf(id), v = (value || '').trim();
  naming = null;
  // An empty name keeps the old one.
  if (keep && r && v && v !== r.g.title) {
    if (rows.some(x => x !== r && x.name === v)) ctx.toast(`You already have a task called “${ctx.esc(v)}”.`);
    else return ctx.doRename(r.g, v);
  }
  ctx.renderMain();
}

/** The Stage select on a task's card. */
export function onPlace(el) {
  const id = +el.dataset.bplace;
  setLane(id, el.value, `Moved to ${LANE_LABEL[el.value]}`);
}

/** Open a task's card, from anywhere. view: 'chat' or 'tabs' (else the part you were on). rename: name it right away. */
export function openCard(id, { view = '', rename = false } = {}) {
  rows = buildRows();
  if (!rowOf(id)) return false;
  if (view) views.set(id, view);
  if (openId !== id) naming = null;
  selId = openId = id;
  ctx.showDashboard();
  if (rename) startRename(id);
  return true;
}
export function closeCard() { openId = null; naming = null; full = false; }

/** Open a card on its chat, ready to type (with words in the field). */
export function openChat(r, text = '') {
  views.set(r.g.id, 'chat');
  naming = null;
  selId = openId = r.g.id;
  CH.compose(r, text);
}

/** Open a card's chat with a page in it, to ask about. False when the group isn't here (yet). */
export function openChatAbout(groupId, about) {
  if (!rows.length || !rowOf(groupId)) rows = buildRows();
  const r = rowOf(groupId);
  if (!r) return false;
  CH.attachPage(r, about);
  openChat(r);
  return true;
}

/** A click on a row (not its button) opens or closes its resume card. */
export function toggleRow(id) {
  selId = id;
  openId = openId === id ? null : id;
  naming = null;
  if (openId == null) full = false;
  ctx.renderMain();
  document.querySelector(`.b-row[data-bgid="${id}"]`)?.focus({ preventScroll: true });
}

/** J/K move, Enter or Space opens the card, W watches, N names a new task, Esc closes the card. */
export function boardKey(e) {
  const k = e.key;
  if (k === 'n') { startTask(); return true; }
  if (k === 'Escape' && openId != null) { if (full) full = false; else closeCard(); ctx.renderMain(); return true; }
  const list = [...document.querySelectorAll('.b-row')].map(n => +n.dataset.bgid);
  if (!list.length) return false;
  let i = list.indexOf(selId);
  if (k === 'j' || k === 'ArrowDown') i = Math.min(list.length - 1, i + 1);
  else if (k === 'k' || k === 'ArrowUp') i = Math.max(0, i < 0 ? 0 : i - 1);
  else if ((k === 'Enter' || k === ' ') && i >= 0) { toggleRow(selId); return true; }
  else if (k === 'w' && selId != null) { const r = rowOf(selId); if (r) quickWatch(r); return true; }
  else return false;
  selId = list[i];
  document.querySelectorAll('.b-row.sel').forEach(n => n.classList.remove('sel'));
  const row = document.querySelector(`.b-row[data-bgid="${selId}"]`);
  row?.classList.add('sel');
  row?.focus({ preventScroll: false });
  return true;
}

/** Drag and drop: the stage a drop here would move a task to, when that move is allowed; else null. */
export function laneDropTarget(e, id) {
  const zone = e.target.closest?.('[data-lane-drop]');
  if (!zone) return null;
  const r = rowOf(id);
  const to = zone.dataset.laneDrop;
  if (!r || !canMove(r.stage, to)) return null;
  const kind = moveKind(r.stage, to);
  return { el: zone, place: 'into', run: () => setLane(id, to, `${kind === 'back' ? 'Dragged it back' : 'Dragged it'} to ${LANE_LABEL[to]}`) };
}

/** While a row is dragged, mark the stages it may go to. */
export function markDropZones(id) {
  const r = rowOf(id);
  document.querySelectorAll('[data-lane-drop]').forEach(z => {
    z.classList.toggle('can-drop', !!r && canMove(r.stage, z.dataset.laneDrop));
  });
}
export function clearDropZones() { document.querySelectorAll('.can-drop, .no-drop').forEach(z => z.classList.remove('can-drop', 'no-drop')); }

/** Every watcher, for the side panel and Settings. */
export const allWatchers = () => watchers;
