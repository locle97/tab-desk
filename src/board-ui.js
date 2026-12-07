// The board (dashboard and side panel): every tab group is a task on your production line of stages.
// A row is the task name, the AI's answer to "ready for the next stage?", its running watchers and one
// main button: *Watch* (add a watcher). A task moves by dragging its row, one stage forward or back.
// Clicking a row opens its card: what's going on, its tabs (click one to switch to it) each with its own
// watchers and Watch button (a watcher watches one tab). Watching starts only when you press Watch.
// Stages and their rules: lib/lanes.js and lib/board.js. Watchers: lib/watch.js.
//
// Stored in chrome.storage.local (this device only), so every Tab Desk page shares it:
//   boardGroups:   { [group name]: { stage, placed, since, trail, seen, lastVerdict } }
//   boardMeta:     { current: group name, enteredAt, lastActive }
//   boardLanes:    [stage, …] your stages from Settings › Stages; missing means the defaults
//   stageVerdicts: { [group name]: { stage, verdict, reason, at, by, ack?, move? } }
//   watchers:      see lib/watch.js

import {
  LANES, LANE_LABEL, LANE_WHO, LANE_COLOR, STAGE, setLanes, stageOf, nextOf, isPlaced, canMove, moveKind, recordMove, verdictFor,
  trackVerdict, historyContext, leadTab, rowButtons, sortRows, changesSince, changesLine, awayFor, forgetOld, ageLabel, awayLabel,
} from './lib/board.js';
import { LANES_KEY, fillTemplate, safeLink } from './lib/lanes.js';
import * as W from './lib/watch.js';
import * as AI from './lib/ai.js';
import { pickElement } from './lib/picker.js';
import { readerFor, pagesLikePattern } from './lib/reading.js';
import { watchRuleFor, cleanPick } from './lib/ai-core.js';
import * as AG from './agents-ui.js';

const GROUPS_KEY = 'boardGroups';
const META_KEY = 'boardMeta';

let ctx = null;
let entries = {};
let meta = {};
let verdicts = {};
let watchers = [];
let presets = W.cleanPresets(null); // your quick prompts for the Watch sheet (Settings › Stages)
let lastEvery = W.EVERY_DEFAULT;     // the "Check every" you last picked, the default for a new watcher
let lastMode = 'change';             // the way of checking you last picked: 'change' (no AI) or 'ai'
let access = false;
let rows = [];               // last drawn rows: { g, name, stage, v, lead, text, since, busy, watchers, placed }
let openId = null;           // group id whose resume card is open
let selId = null;            // keyboard selection
let back = null;             // { away, since, current } while the welcome-back strip shows
let triage = null;           // { running, phase, done, total, current } | { result: html }
const checking = new Set();  // group names with a stage check running
let saveTimer = null;
const dirty = new Set();      // names changed here and not saved yet
let stopChecks = false;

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
  ctx = c;
  try {
    const got = await chrome.storage.local.get([GROUPS_KEY, META_KEY, W.VERDICT_KEY, W.WATCH_KEY, W.PRESETS_KEY, W.EVERY_KEY, W.MODE_KEY]);
    entries = forgetOld(got[GROUPS_KEY] || {});
    meta = got[META_KEY] || {};
    verdicts = got[W.VERDICT_KEY] || {};
    watchers = got[W.WATCH_KEY] || [];
    presets = W.cleanPresets(got[W.PRESETS_KEY]);
    lastEvery = W.cleanEvery(got[W.EVERY_KEY]);
    lastMode = W.cleanMode(got[W.MODE_KEY]);
    access = await AI.hasPageAccess().catch(() => false);
  } catch (e) { console.error('Board storage failed to load', e); }
  await AG.initAgents({ ...c, openCard: id => { if (openId !== id) toggleRow(id); } }).catch(e => console.error('Agents failed to start', e));
  // Watchers saved by older versions watched several tabs: split them, one per tab (redrawn on the change).
  W.migrateWatchers().catch(e => console.error('Watchers failed to migrate', e));
  const away = awayFor(meta.lastActive);
  if (away) back = { away, since: meta.lastActive, current: meta.current };
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    // Another Tab Desk page saved: take its entries, keeping the ones changed here and not saved yet.
    if (ch[GROUPS_KEY]) entries = { ...(ch[GROUPS_KEY].newValue || {}), ...Object.fromEntries([...dirty].filter(n => entries[n]).map(n => [n, entries[n]])) };
    if (ch[META_KEY]) meta = { ...meta, ...(ch[META_KEY].newValue || {}) };
    if (ch[W.VERDICT_KEY]) verdicts = ch[W.VERDICT_KEY].newValue || {};
    if (ch[W.WATCH_KEY]) watchers = ch[W.WATCH_KEY].newValue || [];
    if (ch[W.PRESETS_KEY]) presets = W.cleanPresets(ch[W.PRESETS_KEY].newValue);
    if (ch[W.EVERY_KEY]) lastEvery = W.cleanEvery(ch[W.EVERY_KEY].newValue);
    if (ch[W.MODE_KEY]) lastMode = W.cleanMode(ch[W.MODE_KEY].newValue);
    if ((ch[GROUPS_KEY] || ch[W.VERDICT_KEY] || ch[W.WATCH_KEY]) && !editing()) ctx.renderBoardIfShown();
  });
  chrome.permissions?.onAdded?.addListener(() => { AI.hasPageAccess().then(a => { access = a; }); });
  // The service worker can't run the on-device model: it asks an open Tab Desk page to run the check.
  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type !== 'watch-run' || !msg.id) return;
    W.claim(msg.id).then(ok => ok && W.runCheck(msg.id)).catch(e => console.error('Watch check failed', e));
  });
  // Ages and "checked 1 min ago" move with time.
  setInterval(() => { if (!editing()) ctx.renderBoardIfShown(); }, 30 * 1000);
  noteActivity();
}

const editing = () => !!document.activeElement?.closest?.('.b-detail textarea, .w-sheet, .ag-reply, .ag-sheet');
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

/** Your recent moves on a task, for the AI. */
export const contextFor = name => historyContext(entries[name]);
const hhmm = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// A row shows its running watchers (blue) and the ones that settled and you haven't dismissed yet
// (green done, red failed, orange needs you, grey stopped), for a day.
const SETTLED_FOR = 24 * 3600 * 1000;
const shownOnRow = w => w.state === 'on' || (!w.seen && Date.now() - (w.lastCheck || w.created) < SETTLED_FOR);
const watchersOf = name => watchers.filter(w => w.group === name && shownOnRow(w)).sort((a, b) => (a.state === 'on') - (b.state === 'on'));
const runningOf = name => watchers.filter(w => w.group === name && w.state === 'on');
const urlOf = t => t.url || t.pendingUrl || '';

/** Work out every task's stage and row. Applies automatic moves. */
function buildRows() {
  const now = Date.now();
  const out = [];
  for (const g of ctx.model().groups) {
    let e = entryOf(g.name);
    let changed = false;
    if (!e.since) { e = { ...e, since: now, seen: now }; changed = true; }
    let stage = stageOf(e);
    let v = verdictFor(e, verdicts[g.name]);
    const tv = trackVerdict(e, v, now);
    if (tv.changed) { e = tv.entry; changed = true; }
    // A ready task moves on by itself when its stage says so (or its watcher was told to).
    if (v?.verdict === 'ready' && stage !== 'done' && (STAGE[stage]?.auto || v.move)) {
      const to = nextOf(stage);
      e = recordMove(e, to, `Ready, moved on by itself: ${v.reason || ''}`.trim(), now, { by: 'auto' });
      changed = true;
      stage = to; v = null;
    }
    if (changed) setEntry(g.name, e);
    else if (now - (e.seen || 0) > 60 * 60 * 1000) setEntry(g.name, { ...e, seen: now });
    const lead = leadTab(g.tabs);
    const summary = lead ? ctx.AIUI.tabSummary(lead) : '';
    const text = (v && !(v.verdict === 'needs_you' && v.ack) ? v.reason : '') || summary || (lead ? ctx.titleOf(lead) : 'No tabs');
    out.push({ g, name: g.name, stage, v, lead, text, since: e.since || now, placed: isPlaced(e), watchers: watchersOf(g.name),
      busy: checking.has(g.name) || g.tabs.some(ctx.AIUI.tabBusy) });
  }
  return out;
}

/** Counts for the header: "2 need you · 3 ready · 1 watched". */
export function boardCounts() {
  const live = rows.filter(r => r.stage !== 'done');
  return {
    you: live.filter(r => r.v?.verdict === 'needs_you' && !r.v.ack).length,
    ready: live.filter(r => r.v?.verdict === 'ready').length,
    watched: new Set(watchers.filter(w => w.state === 'on').map(w => w.group)).size,
    agents: AG.workingCount(),
  };
}
export function countsHtml() {
  const { you, ready, watched, agents } = boardCounts();
  const parts = [you ? `<b class="b-you">${you} need${you === 1 ? 's' : ''} you</b>` : 'Nothing needs you'];
  if (ready) parts.push(`<span class="b-ready-n">${ready} ready to move on</span>`);
  if (watched) parts.push(`${watched} watched`);
  if (agents) parts.push(`${agents} ${agents === 1 ? 'agent' : 'agents'} working`);
  return parts.join(' · ');
}

/** Call before drawing the header, so its counts are current. */
export function prepareBoard() { rows = buildRows(); }

/* ---------- drawing ---------- */

const agoText = at => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };

function verdictHtml(r) {
  const esc = ctx.esc;
  const v = r.v;
  const next = LANE_LABEL[nextOf(r.stage)];
  if (r.busy && checking.has(r.name)) return `<div class="b-desc"><span class="ai-spin" aria-hidden="true"></span>Checking whether it’s ready for ${esc(next)}…</div>`;
  if (v?.verdict === 'ready') return `<div class="b-desc b-v ready"><span class="b-vi" aria-hidden="true">✓</span><span title="Ready for ${esc(next)}. ${esc(r.text)}"><b>Ready for ${esc(next)}.</b> ${esc(r.text)}</span></div>`;
  if (v?.verdict === 'needs_you' && !v.ack) return `<div class="b-desc b-v needs"><span class="b-vi" aria-hidden="true">!</span><span title="Needs you. ${esc(r.text)}"><b>Needs you.</b> ${esc(r.text)}</span></div>`;
  return `<div class="b-desc" title="${v ? 'Not yet. ' : ''}${esc(r.text)}">${r.busy ? '<span class="ai-spin" aria-hidden="true"></span>' : ''}${v ? 'Not yet. ' : ''}${esc(r.text)}</div>`;
}

/** What a watcher looks for, in a few words: its quick prompt's name, the stage, or your words. */
function watchWhat(w) {
  if (W.isChange(w)) return w.guide.length > 36 ? `${w.guide.slice(0, 34).trim()}…` : w.guide;
  if (w.kind === 'stage') return `Ready for ${LANE_LABEL[nextOf(w.stage)] || 'the next stage'}`;
  const p = presets.find(x => x.guide === w.guide) || W.DEFAULT_PRESETS.find(x => x.guide === w.guide);
  return p ? p.label : (w.guide.length > 36 ? `${w.guide.slice(0, 34).trim()}…` : w.guide);
}
const W_STATE = { on: 'Watching', met: 'Done', failed: 'Failed', needs_you: 'Needs you', stopped: 'Stopped' };
const W_ICON = { met: '✓', failed: '✕', needs_you: '!', stopped: '■' };
/** The open tab a watcher watches, in task row `r` (null when it's closed or left the group). */
const tabOfWatcher = (r, w) => r.g.tabs.find(t => W.watchesTab(w, t)) || null;
function watchTip(w, r) {
  const t = r ? tabOfWatcher(r, w) : null;
  const on = t ? `\nOn the tab: ${ctx.titleOf(t)}` : '\nIts tab is closed or left this group.';
  const how = W.isChange(w) ? ' (text compare, no AI)' : '';
  if (w.state !== 'on') return `${W_STATE[w.state] || w.state}${w.reason ? `: ${w.reason}` : ''}\nWatched for: ${w.guide}${how}${on}\nNo more checks. Click to watch again or dismiss.`;
  return `Watching for: ${w.guide}${how}${on}${W.isChange(w) && w.repeat ? `\n${w.changes || 0} ${w.changes === 1 ? 'change' : 'changes'} so far` : ''}${w.lastCheck ? `\nLast check ${agoText(w.lastCheck)}${w.reason ? `: ${w.reason}` : ''}` : ''}${w.error ? `\nLast check failed: ${w.error}` : ''}\nClick to change or stop.`;
}
/** A watcher's dot: a blue pulse while it checks, else the colored mark of how it settled. */
const watchMark = w => (w.state === 'on' ? '<span class="pulse" aria-hidden="true"></span>' : `<span class="mark" aria-hidden="true">${W_ICON[w.state] || '■'}</span>`);
/** The watchers on a row, as chips (two at most, then "+N"). Settled ones first, in their color. */
function watchChips(r) {
  const list = r.watchers;
  if (!list.length) return '';
  const esc = ctx.esc;
  const chip = w => `<button class="b-watch st-${esc(w.state)}" data-act="b-watch" data-wid="${esc(w.id)}" type="button" title="${esc(watchTip(w, r))}">${watchMark(w)}${esc(watchWhat(w))}${w.state === 'on' ? (w.lastCheck ? `<span class="ago"> · ${agoText(w.lastCheck)}</span>` : '') : `<span class="ago"> · ${esc(W_STATE[w.state].toLowerCase())}${w.lastCheck ? ` ${agoText(w.lastCheck)}` : ''}</span>`}</button>`;
  const more = list.length > 2 ? `<button class="b-watch more" data-act="b-open" type="button" title="See every watcher on this task">+${list.length - 2}</button>` : '';
  return `<div class="b-watches">${list.slice(0, 2).map(chip).join('')}${more}</div>`;
}

export function renderBoard({ columns = false } = {}) {
  const ICON = ctx.ICON, esc = ctx.esc;
  const now = Date.now();
  if (openId != null && !rows.some(r => r.g.id === openId)) openId = null;
  let h = `<div class="board${columns ? ' cols' : ''}" id="board" style="--lanes:${LANES.length}">`;
  h += backStrip();
  h += `<div class="b-triage" id="bTriage"${triage ? '' : ' hidden'}>${triage ? triageInner() : ''}</div>`;
  LANES.forEach((lane, li) => {
    const list = sortRows(rows.filter(r => r.stage === lane));
    const s = STAGE[lane];
    h += `<section class="b-lane" data-lane="${lane}" data-who="${s.who}" data-lane-drop="${lane}" aria-label="${esc(s.label)}">
      <div class="b-lane-head"><span class="b-lane-num" aria-hidden="true">${li + 1}</span><span class="b-lane-name">${esc(s.label)}</span><span class="n" title="${list.length} ${list.length === 1 ? 'task' : 'tasks'}">${list.length}</span><span class="why">${s.who === 'agent' ? 'agent works' : 'you work'}</span></div>`;
    if (!list.length) h += `<div class="b-empty">Nothing in ${esc(s.label)}.</div>`;
    for (const r of list) {
      const running = r.watchers.filter(w => w.state === 'on').length;
      const btns = rowButtons(r.stage, r.v, r.text, { watching: running > 0, canWatch: true });
      const needs = r.v?.verdict === 'needs_you' && !r.v.ack;
      h += `<div class="b-row${selId === r.g.id ? ' sel' : ''}${needs ? ' needs' : ''}${r.v?.verdict === 'ready' ? ' ready' : ''}" data-bgid="${r.g.id}" draggable="true" tabindex="-1" role="button" aria-expanded="${openId === r.g.id}" title="Click to see what’s going on and its tabs. Drag to the next stage, or back.">
        <div class="b-main">
          <div class="b-name"><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><span class="nm">${esc(r.name)}</span>${r.placed ? '' : '<span class="b-manual" title="Tab Desk put it in the first stage. Open it to place it in the right stage.">new</span>'}<span class="b-age" title="In ${esc(s.label)} since ${esc(hhmm(r.since))}">${ageLabel(now - r.since)}</span></div>
          ${ctx.PRUI ? ctx.PRUI.badgesHtml(r.g.tabs, openId === r.g.id ? { compact: ctx.PANEL, max: Infinity, maxRuns: Infinity } : { compact: ctx.PANEL, max: 3, moreAct: 'b-open' }) : ''}
          ${verdictHtml(r)}
          ${watchChips(r)}
          ${AG.rowChip(r.name)}
        </div>
        <span class="b-btns">${AG.delegateButton({ compact: true })}${needs ? `<button class="b-ack" data-act="b-ack" type="button" title="Acknowledge: nothing for you to do here. The flag goes until the AI finds something new (A)" aria-label="Acknowledge ${esc(r.name)}">${ICON.check}</button>` : ''}${btns.map((b, i) => i).reverse().map(i => `<button class="b-act${i ? ' b-act2' : ''}${btns[i].action === 'watch' ? ' watch' : ''}${btns[i].on ? ' on' : ''}" data-act="b-btn" data-bi="${i}" type="button" title="${esc(buttonTip(btns[i], r))}${i ? '' : ' (Enter)'}">${btns[i].action === 'watch' ? `${ctx.ICON.eye || ''}` : ''}${esc(btns[i].label)}${btns[i].on ? ` <span class="n">${running}</span>` : ''}</button>`).join('')}</span>
      </div>`;
      if (openId === r.g.id) h += detail(r);
    }
    h += '</section>';
  });
  const done = rows.filter(r => r.stage === 'done');
  h += `<div class="b-done" data-lane-drop="done">${done.length ? `<span class="b-done-head">${done.length} done</span>` : `<span class="b-done-head">Done · a task in ${esc(LANE_LABEL[LANES.at(-1)])} moves here when it’s ready</span>`}
    ${done.map(r => `<div class="b-done-row" data-bgid="${r.g.id}" draggable="true"><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><span class="nm">${esc(r.name)}</span><button class="link" data-act="b-move" data-to="${LANES.at(-1)}" type="button">Not done</button><button class="link" data-act="b-save-close" type="button" title="Save this group as a workspace and close its tabs">Save &amp; close</button></div>`).join('')}
  </div>`;
  return h + '</div>';
}


/** The task's card: what's going on, its tabs to jump to, its watchers. */
function detail(r) {
  const esc = ctx.esc;
  const s = STAGE[r.stage];
  const next = nextOf(r.stage);
  const ai = ctx.AIUI.aiEnabled();
  const v = r.v;
  const now = Date.now();
  // What's going on: the AI's answer for this stage, else the lead tab's summary.
  const head = v?.verdict === 'ready' ? `<b class="ok">Ready for ${esc(LANE_LABEL[next])}.</b> `
    : v?.verdict === 'needs_you' && !v.ack ? '<b class="bad">Needs you.</b> '
    : v ? '<b>Not ready yet.</b> ' : '';
  const said = v && !(v.verdict === 'needs_you' && v.ack) ? v.reason : r.text;
  const when = v?.at ? ` <span class="b-dim">Checked ${agoText(v.at)}.</span>` : '';
  const stageLine = r.stage === 'done' ? 'Done.' : `In <b>${esc(s.label)}</b> for ${ageLabel(now - r.since)}.`;
  // Tabs in tab strip order, as in Chrome: switching to one doesn't move it. Click one to switch to it.
  const tabs = [...r.g.tabs].sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
  // A watcher watches one tab, so it shows on that tab's row: what it looks for, how it's going, and
  // Change / Stop (or Watch again / Dismiss). Each tab has its own Watch button.
  // Long lines are cut with an ellipsis; hovering shows the whole text.
  const wLine = w => `${w.state === 'on' ? '' : `${W_STATE[w.state]}, no more checks. `}${W.isChange(w) ? 'No AI · ' : ''}${w.checks} ${w.checks === 1 ? 'check' : 'checks'}${W.isChange(w) && w.repeat ? `, ${w.changes || 0} ${w.changes === 1 ? 'change' : 'changes'}` : ''}${w.lastCheck ? `, last ${agoText(w.lastCheck)}` : ''}${w.reason ? `: ${w.reason}` : ''}${w.error && w.state === 'on' ? ` · ${w.error}` : ''}`;
  const wLi = (w, gone = false) => `<li class="st-${esc(w.state)}" data-wid="${esc(w.id)}">${watchMark(w)}<span class="b-w-text"><b title="Watching for: ${esc(w.guide)}">${esc(watchWhat(w))}</b><span class="b-dim" title="${esc(wLine(w))}">${esc(wLine(w))}</span></span>
    ${w.state === 'on' ? `<button class="link" data-act="b-watch" data-wid="${esc(w.id)}" type="button">Change</button><button class="link" data-act="b-wstop" type="button">Stop</button>`
      : `${gone ? '' : '<button class="link" data-act="b-wresume" type="button" title="Start checking again with the same words">Watch again</button>'}<button class="link" data-act="b-wseen" type="button">Dismiss</button>`}</li>`;
  const tabLi = t => {
    const sum = ai ? ctx.AIUI.tabSummary(t) : '';
    const url = urlOf(t);
    let host = ''; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
    const mine = r.watchers.filter(w => W.watchesTab(w, t));
    const running = mine.filter(w => w.state === 'on').length;
    return `<li class="b-tabrow${mine.length ? ' watched' : ''}${t.active ? ' active' : ''}" data-tid="${t.id}"><div class="b-tabhead"><button class="b-tab" data-act="b-tab" data-tid="${t.id}" type="button" title="Switch to this tab\n${esc(url)}">
      ${ctx.fav ? ctx.fav(url) : ''}<span class="b-tab-text"><span class="b-tab-line"><span class="t" title="${esc(ctx.titleOf(t))}\n${esc(url)}">${esc(ctx.titleOf(t))}</span>${host ? `<span class="dom">${esc(host)}</span>` : ''}</span>${sum ? `<span class="b-tab-sum" title="${esc(sum)}">${esc(sum)}</span>` : ''}</span>
      ${t.active ? '<span class="live" title="The visible tab in its window"></span>' : ''}</button>
      ${`<button class="b-tabwatch${running ? ' on' : ''}" data-act="b-watch" data-tid="${t.id}" type="button" title="${running ? `Add another watcher on this tab (${running} running)` : 'Watch this tab: get a notification when something happens on it'}" aria-label="Watch ${esc(ctx.titleOf(t))}">${ctx.ICON.eye || ''}<span>Watch</span></button>`}</div>
      ${mine.length ? `<ul class="b-wlist">${mine.map(wLi).join('')}</ul>` : ''}</li>`;
  };
  // Watchers whose tab was closed or moved to another group: shown once, so they can be dismissed.
  const lost = r.watchers.filter(w => !r.g.tabs.some(t => W.watchesTab(w, t)));
  return `<div class="b-detail" data-bgid="${r.g.id}" data-lane="${r.stage}">
    <div class="b-now"><p class="b-now-say">${head}${esc(said)}${when}</p><p class="b-now-stage">${stageLine}</p></div>
    ${AG.cardSection(r.name)}
    ${r.placed ? '' : `<div class="b-place"><label class="b-label" for="bplace-${r.g.id}">Which stage is it in?</label>
      <select id="bplace-${r.g.id}" data-bplace="${r.g.id}">${LANES.map(l => `<option value="${l}"${l === r.stage ? ' selected' : ''}>${esc(LANE_LABEL[l])}</option>`).join('')}</select>
      <span class="b-saved">New tasks start in ${esc(LANE_LABEL[LANES[0]])}. Place it once; after that, drag it one stage at a time.</span></div>`}
    <div><div class="b-label">${r.g.tabs.length} ${r.g.tabs.length === 1 ? 'tab' : 'tabs'}</div>${tabs.length ? `<ul class="b-tablist">${tabs.map(tabLi).join('')}</ul>` : '<p class="b-dim">No tabs in this group.</p>'}</div>
    ${lost.length ? `<div><div class="b-label">Its tab was closed</div><ul class="b-wlist">${lost.map(w => wLi(w, true)).join('')}</ul></div>` : ''}
    <div class="b-moves">
      ${ai && next ? `<button class="btn sm ghost" data-act="b-check" type="button" title="Ask now whether it’s ready for ${esc(LANE_LABEL[next])}">${ctx.AIUI.sparkIcon()}Check now</button>` : ''}
      <button class="btn sm ghost" data-act="ag-delegate" type="button" title="Hand a task on this group to an agent">${AG.botIcon()}Delegate</button>
      <span class="grow"></span>
      <button class="btn sm ghost" data-act="b-tabs" type="button" title="Open the group page">${ctx.ICON.go}Group page</button></div>
  </div>`;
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

/* ---------- check all stages ---------- */

function triageInner() {
  const esc = ctx.esc;
  if (triage.result) return triage.result;
  const pct = triage.total ? Math.round((triage.done / triage.total) * 100) : 0;
  const what = triage.phase === 'stages' ? 'Checking' : 'Reading';
  const unit = triage.phase === 'stages' ? 'tasks' : 'tabs';
  return `<div class="b-triage-line"><span>${what} <b>${triage.done} of ${triage.total}</b> ${unit}${triage.current ? ` · ${esc(triage.current)}` : ''}</span><button class="link" data-act="b-triage-stop" type="button">Stop</button></div>
    <div class="b-bar"><i style="width:${pct}%"></i></div>`;
}
function paintTriage() {
  const el = document.getElementById('bTriage');
  if (!el) return;
  el.hidden = !triage;
  el.innerHTML = triage ? triageInner() : '';
}
export const triageRunning = () => !!triage?.running;

/** Read every open tab now, then ask every task whether it is ready for its next stage. */
export function triageAll() {
  if (triage?.running) return;
  const ids = ctx.model().groups.map(g => g.id);
  stopChecks = false;
  const started = ctx.AIUI.summarizeAll(ids, {
    onProgress: p => { triage = { running: true, phase: 'tabs', ...p }; paintTriage(); },
    onDone: ({ stopped, done, total }) => {
      if (stopped) { triage = { result: `<div class="b-triage-line"><span>Stopped after ${done} of ${total} tabs.</span><button class="link" data-act="b-triage-x" type="button">Dismiss</button></div>` }; ctx.renderMain(); return; }
      checkStages(ctx.model().groups.filter(g => stageOf(entryOf(g.name)) !== 'done'));
    },
  });
  if (started) { triage = { running: true, phase: 'tabs', done: 0, total: ctx.model().groups.reduce((n, g) => n + g.tabs.length, 0), current: '' }; ctx.renderMain(); }
}

async function checkStages(groups) {
  const esc = ctx.esc;
  const before = new Map(groups.map(g => [g.name, verdictFor(entryOf(g.name), verdicts[g.name])?.verdict || '']));
  const errors = [];
  for (let i = 0; i < groups.length && !stopChecks; i++) {
    triage = { running: true, phase: 'stages', done: i, total: groups.length, current: groups[i].name };
    paintTriage();
    try { await checkOne(groups[i]); } catch (e) { errors.push(e?.message || String(e)); if (e?.code === 'no-engine') break; }
  }
  rows = buildRows();
  const ready = rows.filter(r => r.v?.verdict === 'ready' && before.get(r.name) !== 'ready');
  const needs = rows.filter(r => r.v?.verdict === 'needs_you' && before.get(r.name) !== 'needs_you');
  const list = [...ready.map(r => `<li><b>${esc(r.name)}</b> is ready for ${esc(LANE_LABEL[nextOf(r.stage)])}</li>`), ...needs.map(r => `<li><b>${esc(r.name)}</b> needs you</li>`)].join('');
  const head = stopChecks ? 'Stopped.' : `Checked ${groups.length} ${groups.length === 1 ? 'task' : 'tasks'}.`;
  triage = { result: `<div class="b-triage-line"><span>${head} <b>${ready.length + needs.length ? `${ready.length} ready, ${needs.length} need you` : 'Nothing new'}</b>${errors.length ? ` · ${esc(errors[0])}` : ''}</span><button class="link" data-act="b-triage-x" type="button">Dismiss</button></div>${list ? `<ul>${list}</ul>` : ''}` };
  ctx.renderMain();
}

/** Ask the AI whether one task is ready for its next stage, and keep the answer. */
async function checkOne(g) {
  const e = entryOf(g.name);
  const stage = stageOf(e);
  if (stage === 'done' || checking.has(g.name)) return;
  checking.add(g.name);
  ctx.renderBoardIfShown();
  try {
    const old = verdictFor(e, verdicts[g.name]);
    const prev = old?.by === 'ai' ? old : null;
    const r = await AI.stageCheck(g, { stage: STAGE[stage], next: LANE_LABEL[nextOf(stage)], history: historyContext(e), lastSig: prev?.sig || '', previous: prev });
    const v = { stage, verdict: r.verdict, reason: r.reason, at: r.at, by: 'ai', engine: r.engine, ...(r.sig ? { sig: r.sig } : {}) };
    // Acknowledged stays acknowledged while the AI says the same thing.
    if (old?.ack && old.verdict === v.verdict && old.reason === v.reason) v.ack = true;
    verdicts = { ...verdicts, [g.name]: v };
    await W.writeVerdict(g.name, v);
  } finally {
    checking.delete(g.name);
    ctx.renderBoardIfShown();
  }
}

/* ---------- actions ---------- */

const rowOf = id => rows.find(r => r.g.id === id);

/** Move a task to a stage (next, back, Done) or place a new one. Refuses jumps forward. */
export function setLane(id, to, label = '') {
  const r = rowOf(id);
  if (!r) return;
  const prev = entryOf(r.name);
  if (to === 'ack') {
    const v = verdicts[r.name];
    if (!v) return;
    const nv = { ...v, ack: true };
    verdicts = { ...verdicts, [r.name]: nv };
    W.writeVerdict(r.name, nv);
    setEntry(r.name, recordMove(prev, r.stage, 'Acknowledged: nothing to do', Date.now()));
    ctx.renderMain();
    return ctx.toast(`Acknowledged ${ctx.esc(r.name)}`, () => { verdicts = { ...verdicts, [r.name]: v }; W.writeVerdict(r.name, v); setEntry(r.name, prev); ctx.renderMain(); });
  }
  const kind = moveKind(r.stage, to, r.placed);
  if (!kind) {
    const nx = nextOf(r.stage);
    return ctx.toast(`${ctx.esc(r.name)} can only move on to ${ctx.esc(LANE_LABEL[nx] || 'the next stage')}, or back.`);
  }
  const text = label || (kind === 'back' ? `Sent back to ${LANE_LABEL[to]}` : kind === 'place' ? `Placed in ${LANE_LABEL[to]}` : `Moved to ${LANE_LABEL[to]}`);
  setEntry(r.name, recordMove(prev, to, text, Date.now()));
  openId = null;
  ctx.renderMain();
  ctx.toast(`${kind === 'back' ? 'Sent' : 'Moved'} ${ctx.esc(r.name)} ${kind === 'back' ? 'back ' : ''}to ${ctx.esc(LANE_LABEL[to])}`, async () => { setEntry(r.name, prev); ctx.renderMain(); });
  // A task arriving in a new stage gets checked against that stage's rule.
  if (to !== 'done' && ctx.AIUI.aiEnabled() && kind !== 'back') setTimeout(() => { const g = ctx.model().groups.find(x => x.name === r.name); if (g) checkOne(g).catch(() => {}); }, 400);
}

/** Switch to the tab a row is about. */
function go(r, t = r?.lead) {
  if (!r || !t) return;
  saveMeta({ current: r.name, enteredAt: Date.now() });
  ctx.perform(() => ctx.A.activateTab(t));
}

/** Values a button's link or text can use. */
const buttonVars = r => ({ url: r.lead ? urlOf(r.lead) : '', title: r.lead ? ctx.titleOf(r.lead) : '', group: r.name, summary: r.lead ? ctx.AIUI.tabSummary(r.lead) : '' });
function buttonTip(b, r) {
  if (b.action === 'watch') { const n = r.watchers.filter(w => w.state === 'on').length; return n ? `Add another watcher (${n} running)` : 'Keep checking this task and notify me when something happens'; }
  if (b.action === 'open') return `Switch to ${r.lead ? ctx.titleOf(r.lead) : r.name}`;
  if (b.action === 'openNext') return `Switch to the tab and move it to ${LANE_LABEL[b.to]}`;
  if (b.action === 'link') return `Open ${fillTemplate(b.arg, buttonVars(r), { link: true })}`;
  if (b.action === 'copy') return 'Copy to the clipboard';
  if (b.action === 'summarize') return 'Read this group’s tabs again now';
  if (b.action === 'saveClose') return 'Save this group as a workspace and close its tabs';
  return b.label;
}

/** Run one of a row's buttons (0 is the main one). */
function runButton(r, i = 0) {
  const b = r && rowButtons(r.stage, r.v, r.text)[i];
  if (!b) return;
  selId = r.g.id;
  switch (b.action) {
    case 'watch': return openWatch(r);
    case 'open': return go(r);
    case 'openNext': go(r); return setLane(r.g.id, b.to, b.label);
    case 'summarize': return ctx.AIUI.summarizeGroup(r.g);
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

/** The Watch sheet for the task holding tab `tabId`, with that tab picked. Returns false when no task holds it. */
export function openWatchForTab(tabId) {
  if (!rows.length) rows = buildRows();
  const r = rows.find(x => x.g.tabs.some(t => t.id === tabId));
  if (!r) return false;
  selId = r.g.id;
  openWatch(r, null, { tabId });
  return true;
}

/** The Delegate sheet for the task holding tab `tabId` (right-click › Delegate to an agent). Returns false when no task holds it. */
export function openDelegateForTab(tabId) {
  if (!rows.length) rows = buildRows();
  return AG.openDelegateForTab(tabId, rows);
}

/** Open the card of the task an agent run works on (a notification click). */
export function openRunCard(runId) {
  if (!rows.length) rows = buildRows();
  const run = AG.allRuns().find(x => x.id === runId);
  const r = run && rows.find(x => x.name === run.group);
  if (!r) return false;
  if (openId !== r.g.id) toggleRow(r.g.id);
  requestAnimationFrame(() => document.querySelector(`.ag-run[data-run="${runId}"]`)?.scrollIntoView({ block: 'center' }));
  return true;
}

/** The Watch sheet for one tab: your words, the tab, how often, when to give up, what to do when it happens. */
function openWatch(r, w = null, { tabId = null } = {}) {
  const esc = ctx.esc;
  const s = STAGE[r.stage];
  const next = LANE_LABEL[nextOf(r.stage)];
  const settled = w && w.state !== 'on';
  // Your quick prompts (Settings › Stages), plus "Ready for <next stage>": first in a stage you work in,
  // second in a stage an agent works in, and none once the task is done.
  const mine = presets.map((p, i) => [`p${i}`, p]);
  const ready = ['ready', { label: `Ready for ${next}`, guide: s?.exit || '' }];
  const list = r.stage === 'done' ? mine : s?.who === 'agent' ? [...mine.slice(0, 1), ready, ...mine.slice(1)] : [ready, ...mine];
  const chips = Object.fromEntries(list);
  const keyOf = x => (x.kind === 'stage' ? 'ready' : list.find(([k, p]) => k !== 'ready' && p.guide === x.guide)?.[0]);
  // The tab: the watcher's own, the one you clicked Watch on, else the task's most recently used tab.
  const tab = (w && tabOfWatcher(r, w)) || r.g.tabs.find(t => t.id === tabId) || r.lead || r.g.tabs[0];
  // A new watcher starts from the first quick prompt this tab isn't watched for yet.
  const taken = new Set(r.watchers.filter(x => x.state === 'on' && W.watchesTab(x, tab)).map(keyOf));
  const aiOn = ctx.AIUI.aiEnabled();
  const wasAi = w && !W.isChange(w);
  // How it checks: compare the text (no AI) or ask the AI. A new watcher starts from the way you last
  // picked; with AI turned off, only the text compare is offered.
  const mode0 = w ? (W.isChange(w) ? 'change' : 'ai') : (aiOn ? lastMode : 'change');
  const curKey = wasAi ? (keyOf(w) || 'custom') : (list.map(([k]) => k).find(k => !taken.has(k)) || 'custom');
  const guide = wasAi ? w.guide : chips[curKey]?.guide || '';
  const isCh = w && W.isChange(w);
  const every = w?.every || lastEvery;
  const giveUp = w ? W.giveUpOf(w) : 4 * 3600;
  const fmt = sec => (sec >= 3600 ? `${sec / 3600} hour${sec === 3600 ? '' : 's'}` : sec >= 60 ? `${sec / 60} min` : `${sec} s`);
  const others = r.watchers.filter(x => x !== w && x.state === 'on' && W.watchesTab(x, tab));
  const title = !w ? 'Watch' : settled ? 'Watch again:' : 'Change a watcher on';
  const tabName = tab ? ctx.titleOf(tab) : r.name;
  const outcome = settled ? `<p class="w-result st-${esc(w.state)}"><span class="mark" aria-hidden="true">${W_ICON[w.state] || '■'}</span><span><b>${esc(W_STATE[w.state] || w.state)}</b>${w.lastCheck ? ` ${agoText(w.lastCheck)}` : ''}${w.reason ? `: ${esc(w.reason)}` : ''} It checks no more until you start it again.</span></p>` : '';
  const othersLine = others.length ? ` ${others.length} other ${others.length === 1 ? 'watcher keeps' : 'watchers keep'} running on this tab.` : '';
  const intro = m => (m === 'change'
    ? `A tab in ${esc(r.name)}. Tab Desk compares the text of this tab at every check and notifies you when it changes. No AI, so it’s cheap enough for many tabs.${othersLine}`
    : `A tab in ${esc(r.name)}. Tab Desk keeps checking this one tab until it happens, notifies you, then stops. The AI is only asked when the page changed.${othersLine}`);
  ctx.openModal(`<div class="dialog-head"><h2>${title} “${esc(tabName)}”</h2><p id="wIntro">${intro(mode0)}</p></div>
    <div class="dialog-body w-sheet">
      ${outcome}
      ${access ? '' : '<p class="w-warn">Watching reads the page of this tab. Allow page access in Settings › General › Privacy first.</p>'}
      <div class="w-field"><span class="w-label">How it checks</span><div class="w-seg" id="wMode"><button type="button" data-v="change" aria-pressed="${mode0 === 'change'}" title="Compare the text with the last check. No AI.">Text changes · no AI</button><button type="button" data-v="ai" aria-pressed="${mode0 === 'ai'}" ${aiOn ? '' : 'disabled title="Turn on AI in Settings › General to ask the AI"'}>Ask the AI</button></div>
        <span class="w-hint" data-mode="change">Best for a badge, a status or a count: pick that part below so the rest of the page doesn’t count.</span>
        <span class="w-hint" data-mode="ai">Best when “done” needs judgment, like an agent finishing or every check passing.</span></div>
      <label class="w-field" data-mode="change"><span class="w-label">Only when it says <span class="w-opt">(optional)</span></span><input id="wMatch" type="text" maxlength="${W.MAX_MATCH}" value="${esc(isCh ? w.match || '' : '')}" placeholder="For example: Merged, Ready, 0 failing">
        <span class="w-hint">Empty: notify on any change to the text it reads. With words: notify once the text says them (case doesn’t matter).</span></label>
      <div class="w-field" data-mode="change"><span class="w-label">What counts</span>
        <label class="w-check"><input type="checkbox" id="wIgnoreNum" ${isCh && w.ignoreNumbers ? 'checked' : ''}><span>Ignore numbers and times (a clock, “5 min ago”, a counter)</span></label></div>
      <div class="w-field" data-mode="ai"><span class="w-label">Start from</span><div class="w-chips" id="wPresets">${list.map(([k, p]) => `<button class="w-chip" type="button" data-p="${k}" aria-pressed="${k === curKey}" title="${esc(p.guide)}">${esc(p.label)}</button>`).join('')}<button class="w-chip" type="button" data-p="custom" aria-pressed="${curKey === 'custom'}">My own words</button></div>
        <span class="w-hint">Change these quick prompts in Settings › Stages.</span></div>
      <label class="w-field" data-mode="ai"><span class="w-label">Tell me when…</span><textarea id="wGuide" rows="3" maxlength="600" placeholder="For example: the deploy on Vercel shows Ready, or it fails.">${esc(guide)}</textarea>
        <span class="w-hint">Your words go to the AI with the pages on every check where something changed. Say what “done” looks like and what should stop the watch early. <button class="link" id="wSavePreset" type="button" ${curKey === 'custom' ? '' : 'hidden'}>Save as a quick prompt</button></span></label>
      ${r.g.tabs.length > 1 ? `<div class="w-field"><span class="w-label">Watch this tab</span><div class="w-tabs" role="radiogroup">${r.g.tabs.map(t => `<label><input type="radio" name="wTab" data-tid="${t.id}" ${t === tab ? 'checked' : ''}><span>${esc(ctx.titleOf(t))}</span></label>`).join('')}</div><span class="w-hint">One watcher watches one tab. To watch another tab too, add a watcher from its row.</span></div>` : ''}
      <div class="w-field"><span class="w-label">What it reads</span><div id="wRead" class="w-read" aria-live="polite"></div></div>
      <div class="w-grid">
        <div class="w-field"><span class="w-label">Check every</span><div class="w-seg" id="wEvery">${W.EVERY.map(x => `<button type="button" data-v="${x}" aria-pressed="${x === every}">${fmt(x)}</button>`).join('')}</div></div>
        <label class="w-field"><span class="w-label">Give up after</span><select id="wGiveUp">${W.GIVE_UP.map(x => `<option value="${x}"${x === giveUp ? ' selected' : ''}>${x ? fmt(x) : 'Never'}</option>`).join('')}</select></label>
      </div>
      <div class="w-field"><span class="w-label">When it happens</span>
        <label class="w-check"><input type="checkbox" id="wNotify" ${w ? (w.notify ? 'checked' : '') : 'checked'}><span>Notify me (a Chrome notification, even with Tab Desk closed)</span></label>
        <label class="w-check" data-mode="change"><input type="checkbox" id="wRepeat" ${isCh && w.repeat ? 'checked' : ''}><span>Keep watching after a change (notify me on every change)</span></label>
        ${r.stage !== 'done' ? `<label class="w-check" data-mode="ai"><input type="checkbox" id="wAsk" ${wasAi ? (w.askStage ? 'checked' : '') : 'checked'}><span>Mark it “Ready for ${esc(next)}” on the board</span></label>
        <label class="w-check" data-mode="ai"><input type="checkbox" id="wMove" ${wasAi && w.move ? 'checked' : ''}><span>Move it to ${esc(next)} on its own</span></label>` : ''}
      </div>
      ${w && !settled ? `<p class="w-hint">Watching since ${esc(hhmm(w.since || w.created))} · ${w.checks} ${w.checks === 1 ? 'check' : 'checks'}${w.lastCheck ? ` · last ${agoText(w.lastCheck)}` : ''}${w.reason ? ` · “${esc(w.reason)}”` : ''}${w.error ? ` · ${esc(w.error)}` : ''}</p>` : ''}
    </div>
    <div class="dialog-foot">${settled ? '<button class="btn" data-m="wseen" type="button">Dismiss</button><span class="grow"></span>' : w ? '<button class="btn" data-m="wstop" type="button">Stop watching</button><span class="grow"></span>' : ''}<button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">${settled ? 'Watch again' : w ? 'Update' : 'Start watching'}</button></div>`,
  box => {
    const $b = q => box.querySelector(q);
    let key = curKey;
    let mode = mode0;
    const saveBtn = $b('#wSavePreset');
    const showMode = () => {
      box.querySelectorAll('[data-mode]').forEach(el => { el.hidden = el.dataset.mode !== mode; });
      box.querySelectorAll('#wMode button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.v === mode)));
      $b('#wIntro').innerHTML = intro(mode);
    };
    box.querySelectorAll('#wMode button').forEach(b => b.onclick = () => { if (!b.disabled) { mode = b.dataset.v; showMode(); } });
    showMode();
    // What the watcher reads (reading.js): the part you pick here, else the part saved on your page rule
    // for pages like this, else a built-in reader, else the whole page.
    let picked = w?.pick ? cleanPick(w.pick) : null;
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
        line = 'The whole page, with what changed since the last check.';
        btns = '<button class="link" type="button" data-rd="pick">Pick a part of the page</button>';
      }
      const lost = w && !settled && w.pickLost && picked && !pickNew ? '<p class="w-warn">The part you picked wasn’t on the page at the last check, so it read the whole page. Pick it again.</p>' : '';
      const save = picked && pickNew && like ? `<label class="w-check"><input type="checkbox" id="wPickRule"><span>Use this part for every watcher on pages like <code>${esc(like)}</code></span></label>` : '';
      $b('#wRead').innerHTML = `${lost}<span class="w-hint w-read-line">${line}</span><span class="w-hint">${btns}</span>${save}`;
      $b('#wRead').querySelectorAll('[data-rd]').forEach(b => b.onclick = () => (b.dataset.rd === 'clear' ? (picked = null, pickNew = false, renderRead()) : startPick()));
    };
    const startPick = async () => {
      const t = curTab();
      if (!t) return;
      if (!access) {
        // Ask inside the click, before any await.
        const ok = await chrome.permissions.request({ origins: AI.PAGE_ORIGINS }).catch(() => false);
        if (!ok) { ctx.toast('Picking a part reads the page. Allow page access first.'); return; }
        access = true;
      }
      if (t.discarded || t.status === 'unloaded') { ctx.toast('That tab is asleep. Open it once, then pick.'); return; }
      const me = await chrome.tabs.getCurrent().catch(() => null);
      $b('#wRead').innerHTML = `<span class="w-hint">Click the part to watch on “${esc(ctx.titleOf(t))}”. Esc cancels.</span>`;
      let got = null;
      try { got = await pickElement(t); } catch (e) { ctx.toast('Tab Desk can’t pick on that page (Chrome keeps some pages closed to extensions).'); }
      // Back to Tab Desk (the side panel stays open by itself).
      if (me) { await chrome.tabs.update(me.id, { active: true }).catch(() => {}); await chrome.windows.update(me.windowId, { focused: true }).catch(() => {}); }
      const p = cleanPick(got);
      if (p) { picked = p; pickNew = true; } else if (got) ctx.toast('Tab Desk couldn’t make a way to find that part again. Try the part around it (↑).');
      renderRead();
    };
    AI.getSettings().then(st => { settings = st; renderRead(); }).catch(() => renderRead());
    renderRead();
    const pick = k => {
      key = k;
      box.querySelectorAll('#wPresets .w-chip').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.p === k)));
      saveBtn.hidden = k !== 'custom';
    };
    box.querySelectorAll('#wPresets .w-chip').forEach(c => c.onclick = () => {
      pick(c.dataset.p);
      if (key !== 'custom') $b('#wGuide').value = chips[key].guide;
      else $b('#wGuide').focus();
    });
    $b('#wGuide').addEventListener('input', () => { if (key !== 'custom' && $b('#wGuide').value !== chips[key]?.guide) pick('custom'); });
    // Keep your own words as a quick prompt, named after their first few words (rename it in Settings).
    saveBtn.onclick = async () => {
      const text = $b('#wGuide').value.trim();
      if (!text) { ctx.toast('Write what to watch for first.'); $b('#wGuide').focus(); return; }
      if (presets.some(p => p.guide === text)) { ctx.toast('That’s already a quick prompt.'); return; }
      if (presets.length >= W.MAX_PRESETS) { ctx.toast(`You have ${W.MAX_PRESETS} quick prompts. Remove one in Settings › Stages first.`); return; }
      const words = text.replace(/[.!?].*$/s, '').split(/\s+/).slice(0, 4).join(' ');
      let label = words.length > 30 ? `${words.slice(0, 29).trim()}…` : words;
      for (let n = 2; presets.some(p => p.label.toLowerCase() === label.toLowerCase()); n++) label = `${words.slice(0, 26)} ${n}`;
      presets = await W.savePresets([...presets, { label, guide: text }]);
      saveBtn.hidden = true;
      ctx.toast(`Saved “${esc(label)}” as a quick prompt. Rename or remove it in Settings › Stages.`);
    };
    box.querySelectorAll('#wEvery button').forEach(b => b.onclick = () => box.querySelectorAll('#wEvery button').forEach(x => x.setAttribute('aria-pressed', String(x === b))));
    $b('[data-m=cancel]').onclick = () => ctx.closeModal();
    if (w && !settled) $b('[data-m=wstop]').onclick = async () => { await W.stopWatcher(w.id); ctx.closeModal(); ctx.toast(`Stopped watching “${esc(tabName)}”`); };
    // The heading names the tab you pick.
    box.querySelectorAll('input[name=wTab]').forEach(x => x.onchange = () => {
      const t = r.g.tabs.find(y => y.id === +x.dataset.tid);
      if (t) box.querySelector('.dialog-head h2').textContent = `${title} “${ctx.titleOf(t)}”`;
      // A picked part belongs to its page.
      picked = null; pickNew = false; renderRead();
    });
    if (settled) $b('[data-m=wseen]').onclick = async () => { await W.updateWatcher(w.id, { seen: true }); ctx.closeModal(); };
    $b('[data-m=ok]').onclick = async () => {
      const text = $b('#wGuide').value.trim();
      const tid = +(box.querySelector('[data-tid]:checked')?.dataset.tid ?? tab?.id);
      const t = r.g.tabs.find(x => x.id === tid);
      if (!text && mode === 'ai') { ctx.toast('Write what to watch for.'); $b('#wGuide').focus(); return; }
      if (!t) { ctx.toast('That tab is gone. Pick another one.'); return; }
      if (!access) {
        // Ask inside the click, before any await.
        const ok = await chrome.permissions.request({ origins: AI.PAGE_ORIGINS }).catch(() => false);
        if (!ok) { ctx.toast('Watching needs page access to read the tab.'); return; }
        access = true;
      }
      const every = W.cleanEvery($b('#wEvery [aria-pressed=true]')?.dataset.v);
      // Remember it: the next Watch sheet and the right-click watch start from it.
      if (every !== lastEvery) { lastEvery = every; W.saveLastEvery(every).catch(e => console.error('Saving the check interval failed', e)); }
      // Keep the picked part on your page rule for pages like this one (Settings › AI › Sites and pages).
      if (picked && pickNew && $b('#wPickRule')?.checked) {
        const pattern = pagesLikePattern(urlOf(t));
        const st = await AI.getSettings();
        const rules = st.rules.some(x => x.pattern === pattern) ? st.rules.map(x => (x.pattern === pattern ? { ...x, pick: picked } : x)) : [...st.rules, { pattern, instructions: '', pick: picked }];
        await AI.saveSettings({ rules });
      }
      if (!w && mode !== lastMode) { lastMode = mode; W.saveLastMode(mode).catch(e => console.error('Saving the way of checking failed', e)); }
      if (w) await W.removeWatcher(w.id);
      if (mode === 'change') {
        await W.startWatcher({
          mode: 'change', pick: picked, match: $b('#wMatch').value, ignoreNumbers: $b('#wIgnoreNum').checked, repeat: $b('#wRepeat').checked,
          group: r.name, groupId: r.g.id, tabId: t.id, url: urlOf(t), stage: r.stage === 'done' ? null : r.stage, every, giveUp: +$b('#wGiveUp').value, notify: $b('#wNotify').checked,
        });
        ctx.closeModal();
        ctx.toast(settled ? `Watching “${esc(ctx.titleOf(t))}” again.` : w ? 'Watcher updated.' : `Watching “${esc(ctx.titleOf(t))}” for a change. No AI is used.`);
        return;
      }
      await W.startWatcher({
        pick: picked,
        group: r.name, groupId: r.g.id, tabId: t.id, url: urlOf(t), guide: key === 'ready' ? (s?.exit || text) : text, kind: key === 'ready' ? 'stage' : 'custom',
        stage: r.stage === 'done' ? null : r.stage, every, giveUp: +$b('#wGiveUp').value,
        notify: $b('#wNotify').checked, askStage: !!$b('#wAsk')?.checked, move: !!$b('#wMove')?.checked,
      });
      ctx.closeModal();
      ctx.toast(settled ? `Watching “${esc(ctx.titleOf(t))}” again.` : w ? 'Watcher updated.' : `Watching “${esc(ctx.titleOf(t))}”. You’ll get a notification when it happens.`);
    };
  });
}

/** data-act="b-…" clicks from dashboard.js. Returns true when handled. */
export function handleBoardAction(a, el, e) {
  const id = +(el.closest('[data-bgid]')?.dataset.bgid ?? NaN);
  const r = rowOf(id);
  if (a.startsWith('ag-')) { if (r) selId = id; return AG.handleAgentAction(a, el, e, r); }
  switch (a) {
    case 'b-btn': e.stopPropagation(); return runButton(r, +el.dataset.bi || 0), true;
    case 'b-move': return setLane(id, el.dataset.to, el.textContent.trim()), true;
    case 'b-ack': e.stopPropagation(); selId = id; return setLane(id, 'ack'), true;
    case 'b-check': return r && checkOne(r.g).catch(err => ctx.toast(ctx.esc(err?.message || String(err)))), true;
    case 'b-watch': { e.stopPropagation(); const w = el.dataset.wid ? watchers.find(x => x.id === el.dataset.wid) : null; return r && openWatch(r, w, { tabId: el.dataset.tid ? +el.dataset.tid : null }), true; }
    case 'b-wstop': { const wid = el.closest('[data-wid]')?.dataset.wid; if (wid) W.stopWatcher(wid).then(() => ctx.toast('Stopped watching.')); return true; }
    case 'b-open': e.stopPropagation(); if (openId !== id) toggleRow(id); return true;
    case 'b-tab': { const t = r?.g.tabs.find(x => x.id === +el.dataset.tid); if (t) { selId = id; go(r, t); } return true; }
    case 'b-wresume': { e.stopPropagation(); const wid = el.closest('[data-wid]')?.dataset.wid; if (wid) W.resumeWatcher(wid).then(x => x && ctx.toast(`Watching ${ctx.esc(x.group)} again.`)); return true; }
    case 'b-wseen': { const wid = el.closest('[data-wid]')?.dataset.wid; if (wid) W.updateWatcher(wid, { seen: true }); return true; }
    case 'b-tabs': return r && ctx.setView({ kind: 'group', id }), true;
    case 'b-save-close': return r && ctx.doSaveClose(r.g), true;
    case 'b-resume': { back = null; if (r) go(r); else ctx.renderMain(); return true; }
    case 'b-back-x': back = null; ctx.renderMain(); return true;
    case 'b-triage': triageAll(); return true;
    case 'b-triage-stop': stopChecks = true; ctx.AIUI.stopAll(); return true;
    case 'b-triage-x': triage = null; ctx.renderMain(); return true;
  }
  return false;
}

/** The "which stage is it in?" select of a new task. */
export function onPlace(el) {
  const id = +el.dataset.bplace;
  setLane(id, el.value, `Placed in ${LANE_LABEL[el.value]}`);
}

/** A click on a row (not its button) opens or closes its resume card. */
export function toggleRow(id) {
  selId = id;
  openId = openId === id ? null : id;
  ctx.renderMain();
  document.querySelector(`.b-row[data-bgid="${id}"]`)?.focus({ preventScroll: true });
}

/** J/K move, Enter does the main button (Watch), Space opens, A acknowledges, W watches. */
export function boardKey(e) {
  const list = [...document.querySelectorAll('.b-row')].map(n => +n.dataset.bgid);
  if (!list.length) return false;
  let i = list.indexOf(selId);
  const k = e.key;
  if (k === 'j' || k === 'ArrowDown') i = Math.min(list.length - 1, i + 1);
  else if (k === 'k' || k === 'ArrowUp') i = Math.max(0, i < 0 ? 0 : i - 1);
  else if (k === 'Enter' && selId != null) { runButton(rowOf(selId)); return true; }
  else if (k === ' ' && selId != null) { toggleRow(selId); return true; }
  else if (k === 'a' && selId != null) { const r = rowOf(selId); if (r?.v?.verdict === 'needs_you' && !r.v.ack) setLane(selId, 'ack'); return true; }
  else if (k === 'w' && selId != null) { const r = rowOf(selId); if (r) openWatch(r); return true; }
  else if (k === 'Escape' && openId != null) { openId = null; ctx.renderMain(); return true; }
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
  if (!r || !canMove(r.stage, to, r.placed)) return null;
  const kind = moveKind(r.stage, to, r.placed);
  return { el: zone, place: 'into', run: () => setLane(id, to, `${kind === 'back' ? 'Dragged it back' : 'Dragged it'} to ${LANE_LABEL[to]}`) };
}

/** While a row is dragged, mark the stages it may go to. */
export function markDropZones(id) {
  const r = rowOf(id);
  document.querySelectorAll('[data-lane-drop]').forEach(z => {
    z.classList.toggle('can-drop', !!r && canMove(r.stage, z.dataset.laneDrop, r.placed));
    z.classList.toggle('no-drop', !!r && z.dataset.laneDrop !== r.stage && !canMove(r.stage, z.dataset.laneDrop, r.placed));
  });
}
export function clearDropZones() { document.querySelectorAll('.can-drop, .no-drop').forEach(z => z.classList.remove('can-drop', 'no-drop')); }

/** Every watcher, for the side panel and Settings. */
export const allWatchers = () => watchers;
