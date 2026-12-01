// The action board (dashboard and side panel): one row per tab group, in the lane of the next thing
// that has to happen, oldest waiting first. A row is the group name, one line on what's needed and one
// button that switches to the tab that needs you. Clicking a row opens its resume card: your note,
// what changed since you last looked, and moves to the next lane. Lanes and rules: lib/board.js.
//
// Stored in chrome.storage.local (this device only), so every Tab Desk page shares it:
//   boardGroups: { [group name]: { note, noteAt, override: {lane, sig, at}, snoozeUntil, lane, since, trail, seen } }
//   boardMeta:   { current: group name, enteredAt, lastActive }
//   boardLanes:  [lane, …] your lane setup from Settings › Board (lib/lanes.js); missing means the defaults

import {
  LANES, LANE_LABEL, LANE_WHY, LANE_EMPTY, LANE_WHO, LANE_COLOR, MOVES, SNOOZE_MS, groupLane, leadTab, rowButtons, trackLane, sortRows, ackLane, recordMove, historyContext,
  changesSince, changesLine, needsNote, awayFor, forgetOld, ageLabel, awayLabel, setLanes, isYouLane,
} from './lib/board.js';
import { LANES_KEY, fillTemplate, safeLink } from './lib/lanes.js';

const GROUPS_KEY = 'boardGroups';
const META_KEY = 'boardMeta';

let ctx = null;
let entries = {};
let meta = {};
let rows = [];               // last drawn rows: { g, name, lane, manual, snoozed, lead, text, since }
let openId = null;           // group id whose resume card is open
let selId = null;            // keyboard selection
let back = null;             // { away, since, current } while the welcome-back strip shows
let triage = null;           // { running, done, total, current } | { result: html }
const fresh = new Set();     // group names moved by the last Triage all
let saveTimer = null;
const dirty = new Set();      // names changed here and not saved yet

/**
 * Load your lane setup and use it for the board and the AI statuses. Call before anything summarizes.
 * When another page saves a new setup, it is applied here too and `onChange` redraws.
 */
export async function loadLanes(onChange) {
  try { applyLanes((await chrome.storage.local.get(LANES_KEY))[LANES_KEY]); } catch (e) { console.error('Lane setup failed to load', e); applyLanes(null); }
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch[LANES_KEY]) { applyLanes(ch[LANES_KEY].newValue); onChange?.(); }
  });
}
function applyLanes(raw) {
  setLanes(raw);
  // Lane colors, for the board and the status pills.
  let el = document.getElementById('laneColors');
  if (!el) { el = document.createElement('style'); el.id = 'laneColors'; document.head.append(el); }
  el.textContent = LANES.map(l => {
    const c = `var(--g-${LANE_COLOR[l]})`;
    return `.st-${l}{--s:${c}}.b-lane[data-lane="${l}"]:not([data-who="nobody"]){--lc:${c}}.b-back-note .b-act[data-lane="${l}"]{--lc2:${c}}`;
  }).join('\n');
}

export async function initBoard(c) {
  ctx = c;
  try {
    const got = await chrome.storage.local.get([GROUPS_KEY, META_KEY]);
    entries = forgetOld(got[GROUPS_KEY] || {});
    meta = got[META_KEY] || {};
  } catch (e) { console.error('Board storage failed to load', e); }
  const away = awayFor(meta.lastActive);
  if (away) back = { away, since: meta.lastActive, current: meta.current };
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    // Another Tab Desk page saved: take its entries, keeping the ones changed here and not saved yet.
    if (ch[GROUPS_KEY]) entries = { ...(ch[GROUPS_KEY].newValue || {}), ...Object.fromEntries([...dirty].filter(n => entries[n]).map(n => [n, entries[n]])) };
    if (ch[META_KEY]) meta = { ...meta, ...(ch[META_KEY].newValue || {}) };
    if (ch[GROUPS_KEY] && !editing()) ctx.renderBoardIfShown();
  });
  // Ages and snoozes move with time.
  setInterval(() => { if (!editing()) ctx.renderBoardIfShown(); }, 60 * 1000);
  noteActivity();
}

const editing = () => !!document.activeElement?.closest?.('.b-detail textarea, .b-sheet');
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

/** A tab became active: remember which group you are in, for "where you stopped". */
export function noteActiveTab(t, group) {
  noteActivity();
  if (!group || group.name === meta.current) return;
  saveMeta({ current: group.name, enteredAt: Date.now() });
}

/* ---------- drawing ---------- */

const statusOf = t => ctx.AIUI.tabStatusOf(t);
const writtenAt = t => ctx.AIUI.tabWrittenAt(t);

/** Your note and recent moves on a group, for the AI prompt of its tabs. */
export const contextFor = name => historyContext(entries[name]);
const hhmm = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Work out every group's lane and row, and record lane changes on its trail. */
function buildRows() {
  const now = Date.now();
  const out = [];
  for (const g of ctx.model().groups) {
    let e = entryOf(g.name);
    const r = groupLane(g.tabs, statusOf, e, now, writtenAt);
    if (r.expired) e = { ...e, override: undefined };
    const lead = leadTab(g.tabs, statusOf, r.manual ? r.auto : r.lane);
    const summary = lead ? ctx.AIUI.tabSummary(lead) : '';
    let text = summary || (lead ? ctx.titleOf(lead) : 'No tabs');
    if (r.snoozed) text = `Snoozed until ${hhmm(e.snoozeUntil)}. ${text}`;
    const t = trackLane(e, r.lane, summary || text, now);
    if (t.changed || r.expired) setEntry(g.name, t.entry);
    else if (now - (e.seen || 0) > 60 * 60 * 1000) setEntry(g.name, { ...e, seen: now });
    out.push({ g, name: g.name, lane: r.lane, manual: r.manual, snoozed: r.snoozed, lead, text, since: t.entry.since || now, busy: g.tabs.some(ctx.AIUI.tabBusy) });
  }
  return out;
}

/** Counts for the header: "3 need you · 2 working". */
export function boardCounts() {
  const list = rows.length ? rows : [];
  const you = list.filter(r => isYouLane(r.lane)).length;
  return { you, working: list.filter(r => LANE_WHO[r.lane] === 'agent').length };
}
export function countsHtml() {
  const { you, working } = boardCounts();
  return `${you ? `<b class="b-you">${you} need you</b>` : 'Nothing needs you'}${working ? ` · ${working} working` : ''}`;
}

/** Call before drawing the header, so its counts are current. */
export function prepareBoard() { rows = buildRows(); }

export function renderBoard({ columns = false } = {}) {
  const ICON = ctx.ICON, esc = ctx.esc;
  const now = Date.now();
  if (openId != null && !rows.some(r => r.g.id === openId)) openId = null;
  let h = `<div class="board${columns ? ' cols' : ''}" id="board" style="--lanes:${LANES.length}">`;
  h += backStrip();
  h += `<div class="b-triage" id="bTriage"${triage ? '' : ' hidden'}>${triage ? triageInner() : ''}</div>`;
  for (const lane of LANES) {
    const list = sortRows(rows.filter(r => r.lane === lane && !(r.lane === 'done')));
    h += `<section class="b-lane" data-lane="${lane}" data-who="${LANE_WHO[lane]}" data-lane-drop="${lane}" aria-label="${esc(LANE_LABEL[lane])}">
      <div class="b-lane-head"><span class="b-lane-dot"></span>${esc(LANE_LABEL[lane])} <span class="n">${list.length}</span><span class="why">${LANE_WHY[lane]}</span></div>`;
    if (!list.length) h += `<div class="b-empty">${LANE_EMPTY[lane]}</div>`;
    for (const r of list) {
      const e = entryOf(r.name);
      const btns = rowButtons(lane, r.text);
      h += `<div class="b-row${selId === r.g.id ? ' sel' : ''}" data-bgid="${r.g.id}" draggable="true" tabindex="-1" role="button" aria-expanded="${openId === r.g.id}" title="Click for your note and what changed. Drag to another lane.">
        <div class="b-main">
          <div class="b-name"><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><span class="nm">${esc(r.name)}</span>${fresh.has(r.name) ? '<span class="b-new" title="Moved by the last Triage all"></span>' : ''}${e.note ? `<span class="b-noted" title="${esc(e.note)}">${ICON.pen}</span>` : ''}${r.manual ? `<span class="b-manual" title="You put it here. It stays until a tab shows something new after that.">${e.override?.kind === 'ack' ? 'acknowledged' : 'set by you'}</span>` : ''}<span class="b-age" title="In ${esc(LANE_LABEL[lane])} since ${esc(hhmm(r.since))}">${ageLabel(now - r.since)}</span></div>
          <div class="b-desc">${r.busy ? '<span class="ai-spin" aria-hidden="true"></span>' : ''}${esc(r.text)}</div>
        </div>
        <span class="b-btns">${isYouLane(lane) ? `<button class="b-ack" data-act="b-ack" type="button" title="Acknowledge: nothing for you to do. It moves to ${esc(LANE_LABEL[ackLane(r.g.tabs, statusOf)])} until something new happens (A)" aria-label="Acknowledge ${esc(r.name)}">${ICON.check}</button>` : ''}${btns.map((b, i) => i).reverse().map(i => `<button class="b-act${i ? ' b-act2' : ''}" data-act="b-btn" data-bi="${i}" type="button" title="${esc(buttonTip(btns[i], r))}${i ? '' : ' (Enter)'}">${esc(btns[i].label)}</button>`).join('')}</span>
      </div>`;
      if (openId === r.g.id) h += detail(r);
    }
    h += '</section>';
  }
  const done = rows.filter(r => r.lane === 'done');
  h += `<div class="b-done" data-lane-drop="done">${done.length ? `<span class="b-done-head">${done.length} done</span>` : '<span class="b-done-head">Drop a group here when it’s done</span>'}
    ${done.map(r => `<div class="b-done-row" data-bgid="${r.g.id}" draggable="true"><span class="b-gdot" style="background:var(--g-${esc(r.g.color)})"></span><span class="nm">${esc(r.name)}</span><button class="link" data-act="b-move" data-to="auto" type="button">Not done</button><button class="link" data-act="b-save-close" type="button" title="Save this group as a workspace and close its tabs">Save &amp; close</button></div>`).join('')}
  </div>`;
  return h + '</div>';
}

function detail(r) {
  const esc = ctx.esc;
  const e = entryOf(r.name);
  const trail = (e.trail || []).slice(-4);
  const moves = [...(MOVES[r.lane] || [])];
  if (isYouLane(r.lane)) moves.unshift(['Acknowledge', 'ack']);
  if (r.manual) moves.push(['Let the AI decide', 'auto']);
  return `<div class="b-detail" data-bgid="${r.g.id}" data-lane="${r.lane}">
    <div><label class="b-label" for="bnote-${r.g.id}">Your note</label>
      <textarea id="bnote-${r.g.id}" data-bnote="${r.g.id}" rows="2" placeholder="Where to pick up, what’s left, what to check">${esc(e.note || '')}</textarea>
      <div class="b-saved" id="bsaved-${r.g.id}">${e.noteAt ? `Saved ${esc(hhmm(e.noteAt))}` : ''}</div></div>
    ${trail.length ? `<div><div class="b-label">Since you last looked</div><ol class="b-trail">${trail.map(x => `<li${x.by === 'you' ? ' class="by-you"' : ''}><time>${esc(hhmm(x.at))}</time><span><b>${esc(LANE_LABEL[x.lane] || '')}</b>${x.text ? ` · ${x.by === 'you' ? 'You: ' : ''}${esc(x.text)}` : ''}</span></li>`).join('')}</ol></div>` : ''}
    <div class="b-moves">${moves.map(([label, to]) => `<button class="btn sm" data-act="b-move" data-to="${esc(to)}" type="button">${esc(label)}</button>`).join('')}
      <span class="grow"></span>
      ${ctx.AIUI.aiEnabled() ? `<button class="btn sm ghost" data-act="b-sum" type="button" title="Read this group’s tabs again now">${ctx.AIUI.sparkIcon()}Summarize</button>` : ''}
      <button class="btn sm ghost" data-act="b-tabs" type="button" title="Every tab in this group">${ctx.ICON.go}${ctx.PANEL ? 'Tabs' : `${r.g.tabs.length} tabs`}</button></div>
  </div>`;
}

function backStrip() {
  if (!back) return '';
  const esc = ctx.esc;
  const changes = changesSince(entries, back.since);
  const cur = back.current && rows.find(r => r.name === back.current);
  const e = cur ? entryOf(cur.name) : null;
  return `<section class="b-back" aria-label="Welcome back">
    <div class="b-back-head"><strong>Welcome back. You were away ${esc(awayLabel(back.away))}.</strong><button class="link" data-act="b-back-x" type="button">Dismiss</button></div>
    <div class="b-back-changes">${esc(changesLine(changes))}</div>
    ${cur ? `<div class="b-back-note" data-bgid="${cur.g.id}"><div class="txt"><span class="grp">You were on ${esc(cur.name)}</span><span class="said">${e?.note ? `“${esc(e.note)}”` : 'No note left.'}</span></div><button class="b-act" data-lane="${cur.lane}" data-act="b-resume" type="button">Resume</button></div>` : ''}
  </section>`;
}

/* ---------- triage all ---------- */

function triageInner() {
  const esc = ctx.esc;
  if (triage.result) return triage.result;
  const pct = triage.total ? Math.round((triage.done / triage.total) * 100) : 0;
  return `<div class="b-triage-line"><span>Reading <b>${triage.done} of ${triage.total}</b> tabs${triage.current ? ` · ${esc(triage.current)}` : ''}</span><button class="link" data-act="b-triage-stop" type="button">Stop</button></div>
    <div class="b-bar"><i style="width:${pct}%"></i></div>`;
}
function paintTriage() {
  const el = document.getElementById('bTriage');
  if (!el) return;
  el.hidden = !triage;
  el.innerHTML = triage ? triageInner() : '';
}
export const triageRunning = () => !!triage?.running;

/** Read every open tab now, then say which groups moved lane. */
export function triageAll() {
  if (triage?.running) return;
  const before = new Map(rows.map(r => [r.name, r.lane]));
  const ids = ctx.model().groups.map(g => g.id);
  fresh.clear();
  const started = ctx.AIUI.summarizeAll(ids, {
    onProgress: p => { triage = { running: true, ...p }; paintTriage(); },
    onDone: ({ stopped, done, total, skipped }) => {
      rows = buildRows();
      const moved = rows.filter(r => before.has(r.name) && before.get(r.name) !== r.lane);
      moved.forEach(r => fresh.add(r.name));
      const esc = ctx.esc;
      const head = stopped
        ? `Stopped after ${done} of ${total} tabs.`
        : `Read ${total - skipped} tabs in ${ids.length} groups${skipped ? `, skipped ${skipped} Tab Desk can’t read` : ''}.`;
      const list = moved.length ? `<ul>${moved.map(r => `<li><b>${esc(r.name)}</b> → ${esc(LANE_LABEL[r.lane])}</li>`).join('')}</ul>` : '';
      triage = { result: `<div class="b-triage-line"><span>${head} <b>${moved.length ? `${moved.length} moved` : 'Nothing moved'}</b></span><button class="link" data-act="b-triage-x" type="button">Dismiss</button></div>${list}` };
      ctx.renderMain();
    },
  });
  if (started) { triage = { running: true, done: 0, total: ids.reduce((n, id) => n + (ctx.model().groups.find(g => g.id === id)?.tabs.length || 0), 0), current: '' }; ctx.renderMain(); }
}

/* ---------- actions ---------- */

const rowOf = id => rows.find(r => r.g.id === id);

/** Put a group in a lane by hand ('auto' gives it back to its tabs; 'snooze' hides it for an hour). */
export function setLane(id, to, label = '') {
  const r = rowOf(id);
  if (!r || !(to in LANE_LABEL || ['snooze', 'auto', 'ack'].includes(to))) return;
  const prev = entryOf(r.name);
  let e = { ...prev };
  let msg;
  if (to === 'snooze') { e.snoozeUntil = Date.now() + SNOOZE_MS; msg = `Snoozed ${ctx.esc(r.name)} until ${hhmm(e.snoozeUntil)}`; }
  else if (to === 'auto') { delete e.override; delete e.snoozeUntil; msg = `${ctx.esc(r.name)} follows its tabs again`; }
  else if (to === 'ack') {
    const lane = ackLane(r.g.tabs, statusOf);
    e = recordMove(e, lane, 'Acknowledged: nothing to do', Date.now(), { kind: 'ack' });
    delete e.snoozeUntil;
    msg = `Acknowledged ${ctx.esc(r.name)}. It's in ${ctx.esc(LANE_LABEL[lane])} until something new happens`;
  } else {
    e = recordMove(e, to, label || `Moved it to ${LANE_LABEL[to]}`);
    delete e.snoozeUntil;
    msg = `Moved ${ctx.esc(r.name)} to ${ctx.esc(LANE_LABEL[to])}. It stays there until something new happens`;
  }
  setEntry(r.name, e);
  openId = null;
  fresh.delete(r.name);
  ctx.renderMain();
  ctx.toast(msg, async () => { setEntry(r.name, prev); ctx.renderMain(); });
}

/** Switch to the tab a row is about. Leaving the group you were in asks where you stopped. */
function go(r) {
  if (!r?.lead) return;
  const cur = meta.current && meta.current !== r.name && rows.find(x => x.name === meta.current);
  if (cur && needsNote(entryOf(cur.name), meta.enteredAt)) return askNote(cur, () => doGo(r));
  doGo(r);
}
function doGo(r) {
  saveMeta({ current: r.name, enteredAt: Date.now() });
  ctx.perform(() => ctx.A.activateTab(r.lead));
}

/** Values a button's link or text can use. */
const buttonVars = r => ({ url: r.lead ? (r.lead.url || r.lead.pendingUrl || '') : '', title: r.lead ? ctx.titleOf(r.lead) : '', group: r.name, summary: r.lead ? ctx.AIUI.tabSummary(r.lead) : '' });
function buttonTip(b, r) {
  const to = b.to ? LANE_LABEL[b.to] : '';
  if (b.action === 'open') return `Switch to ${r.lead ? ctx.titleOf(r.lead) : r.name}`;
  if (b.action === 'openMove') return `Switch to the tab and move it to ${to}`;
  if (b.action === 'move') return `Move it to ${to}`;
  if (b.action === 'link') return `Open ${fillTemplate(b.arg, buttonVars(r), { link: true })}`;
  if (b.action === 'copy') return 'Copy to the clipboard';
  if (b.action === 'summarize') return 'Read this group’s tabs again now';
  return b.label;
}

/** Run one of a row's buttons (0 is the main one). */
function runButton(r, i = 0) {
  const b = r && rowButtons(r.lane, r.text)[i];
  if (!b) return;
  selId = r.g.id;
  switch (b.action) {
    case 'open': return go(r);
    case 'openMove': go(r); return setLane(r.g.id, b.to, b.label);
    case 'move': return setLane(r.g.id, b.to, b.label);
    case 'summarize': return ctx.AIUI.summarizeGroup(r.g);
    case 'saveClose': return ctx.doSaveClose(r.g);
    case 'link': {
      const url = safeLink(fillTemplate(b.arg, buttonVars(r), { link: true }));
      if (!url) return ctx.toast('This button’s link isn’t a web address. Change it in Settings › Board.');
      return chrome.tabs.create({ url, active: true }).catch(() => ctx.toast('Couldn’t open the link.'));
    }
    case 'copy': {
      const text = fillTemplate(b.arg, buttonVars(r));
      return navigator.clipboard.writeText(text).then(() => ctx.toast('Copied'), () => ctx.toast('Couldn’t copy to the clipboard.'));
    }
  }
}

function askNote(cur, then) {
  const esc = ctx.esc;
  document.querySelector('.b-sheet')?.remove();
  const el = document.createElement('div');
  el.className = 'b-sheet';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', `Note for ${cur.name}`);
  el.innerHTML = `<label class="q" for="bSheetInput">Leaving <b>${esc(cur.name)}</b>. Where did you stop?</label>
    <input id="bSheetInput" type="text" autocomplete="off" value="${esc(entryOf(cur.name).note || '')}" placeholder="e.g. Read the retry code, still need the queue worker">
    <div class="btns"><button class="btn sm ghost" data-b="skip" type="button">Skip</button><button class="btn sm primary" data-b="save" type="button">Save note</button></div>`;
  document.body.append(el);
  const input = el.querySelector('input');
  const close = save => {
    if (save) saveNote(cur.name, input.value);
    else saveMeta({ enteredAt: Date.now() }); // don't ask again for this visit
    el.remove();
    then();
  };
  el.querySelector('[data-b=save]').onclick = () => close(true);
  el.querySelector('[data-b=skip]').onclick = () => close(false);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); close(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); }
  });
  input.focus();
  input.select();
}

function saveNote(name, text) {
  const note = String(text || '').trim().slice(0, 500);
  setEntry(name, { ...entryOf(name), note, noteAt: Date.now() });
}

/** data-act="b-…" clicks from dashboard.js. Returns true when handled. */
export function handleBoardAction(a, el, e) {
  const id = +(el.closest('[data-bgid]')?.dataset.bgid ?? NaN);
  const r = rowOf(id);
  switch (a) {
    case 'b-go': e.stopPropagation(); selId = id; return go(r), true;
    case 'b-btn': e.stopPropagation(); return runButton(r, +el.dataset.bi || 0), true;
    case 'b-move': return setLane(id, el.dataset.to, el.textContent.trim()), true;
    case 'b-ack': e.stopPropagation(); selId = id; return setLane(id, 'ack'), true;
    case 'b-sum': return r && ctx.AIUI.summarizeGroup(r.g), true;
    case 'b-tabs': return r && ctx.setView({ kind: 'group', id }), true;
    case 'b-save-close': return r && ctx.doSaveClose(r.g), true;
    case 'b-resume': { back = null; if (r) go(r); else ctx.renderMain(); return true; }
    case 'b-back-x': back = null; ctx.renderMain(); return true;
    case 'b-triage': triageAll(); return true;
    case 'b-triage-stop': ctx.AIUI.stopAll(); return true;
    case 'b-triage-x': triage = null; fresh.clear(); ctx.renderMain(); return true;
  }
  return false;
}

/** A click on a row (not its button) opens or closes its resume card. */
export function toggleRow(id, focusNote = false) {
  selId = id;
  openId = openId === id ? null : id;
  ctx.renderMain();
  if (openId != null && focusNote) document.getElementById(`bnote-${id}`)?.focus();
  else document.querySelector(`.b-row[data-bgid="${id}"]`)?.focus({ preventScroll: true });
}

/** Typing in a note saves it shortly after. */
let noteTimer = null;
export function onNoteInput(el) {
  const id = +el.dataset.bnote;
  const r = rowOf(id);
  if (!r) return;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    saveNote(r.name, el.value);
    const s = document.getElementById(`bsaved-${id}`);
    if (s) s.textContent = `Saved ${hhmm(Date.now())}`;
  }, 400);
}

/** J/K/arrows move, Enter does the row's action, Space opens it, N writes a note. Returns true when handled. */
export function boardKey(e) {
  const list = [...document.querySelectorAll('.b-row')].map(n => +n.dataset.bgid);
  if (!list.length) return false;
  let i = list.indexOf(selId);
  const k = e.key;
  if (k === 'j' || k === 'ArrowDown') i = Math.min(list.length - 1, i + 1);
  else if (k === 'k' || k === 'ArrowUp') i = Math.max(0, i < 0 ? 0 : i - 1);
  else if (k === 'Enter' && selId != null) { runButton(rowOf(selId)); return true; }
  else if (k === ' ' && selId != null) { toggleRow(selId); return true; }
  else if (k === 'a' && selId != null) { const r = rowOf(selId); if (r && isYouLane(r.lane)) setLane(selId, 'ack'); return true; }
  else if (k === 'n' && selId != null) { openId = null; toggleRow(selId, true); return true; }
  else if (k === 'Escape' && openId != null) { openId = null; ctx.renderMain(); return true; }
  else return false;
  selId = list[i];
  document.querySelectorAll('.b-row.sel').forEach(n => n.classList.remove('sel'));
  const row = document.querySelector(`.b-row[data-bgid="${selId}"]`);
  row?.classList.add('sel');
  row?.focus({ preventScroll: false });
  return true;
}

/** Drag and drop: the lane a drop at this element would put a group in, or null. */
export function laneDropTarget(e, id) {
  const zone = e.target.closest?.('[data-lane-drop]');
  if (!zone) return null;
  const r = rowOf(id);
  const to = zone.dataset.laneDrop;
  if (!r || r.lane === to) return null;
  return { el: zone, place: 'into', run: () => setLane(id, to, `Dragged it to ${LANE_LABEL[to]}`) };
}
