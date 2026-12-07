// Watchers: keep checking one tab and notify you when what you asked for happens ("Claude finished",
// "CI passed", "the deploy is live"). Each watcher watches exactly one tab: it has your words, that tab,
// how often to check and when to give up. A tab can have several watchers; a task (tab group) shows each
// one on its tab's row. A Chrome alarm wakes the service worker for every check; the AI is only
// asked when a watched page changed. When the on-device model can't run in the service worker, an open
// Tab Desk page runs the check instead (see background.js and board-ui.js).
//
// Stored in chrome.storage.local:
//   watchers:      [{ id, group, groupId, tabId, url, guide, kind: 'custom'|'stage', stage, every, until,
//                     giveUp, notify, askStage, move, state, reason, lastCheck, lastSig, checks, errors,
//                     notified, seen, created, since }]
//   watchPresets:  [{ label, guide }]  your quick prompts for the Watch sheet (Settings › Stages)
//   watchEvery:    seconds, the "Check every" you last picked (the default for the Watch sheet and the right-click watch)
//   watchSnap:<id> what a running watcher read when the AI last answered, to tell it what changed since (reading.js)
//
// A watcher can carry pick: { sels, label }, the element you picked on its page in the Watch sheet: it
// then reads only that element (reading.js says what it reads otherwise). read: how its last check read
// the page ('picked', a built-in reader's id, or 'page'); pickLost: the picked element wasn't found then.
//
// A watcher is 'on' (checking, shown blue) until its goal settles: 'met' (green), 'failed' (red),
// 'needs_you' (orange) or 'stopped' (gave up, too many errors, or you stopped it). A settled watcher
// checks no more; resumeWatcher() starts it again with the same words.
// A watcher with mode: 'change' never asks the AI (see reading.js changeCheck): each check compares the
// text it reads (the picked part, or the page) with the last check and notifies when it changed, or when
// it starts saying `match`. ignoreNumbers: numbers and times don't count as a change. repeat: it keeps
// watching after it notifies (changes counts them) instead of settling 'met'. Its guide is generated
// (changeGuide) so the board shows what it watches. Because no AI runs, it works with AI turned off and
// always runs in the service worker.
//   watchMode:     'change' | 'ai', the way of checking you last picked in the Watch sheet
//   stageVerdicts: { [group name]: { stage, verdict, reason, at, by, move? } }  (also written by stage checks)

import * as AI from './ai.js';
import { cleanPick, fnv } from './ai-core.js';
import { changeCheck, changeText, changeGuide, snapOf } from './reading.js';

export const WATCH_KEY = 'watchers';
export const VERDICT_KEY = 'stageVerdicts';
export const LOCK_KEY = 'watchLocks';
export const EVERY = [30, 60, 300, 900];           // seconds
export const GIVE_UP = [3600, 4 * 3600, 12 * 3600, 0]; // seconds, 0 = never
export const MAX_ERRORS = 5;
export const MAX_PER_TASK = 6;
export const SETTLED = ['met', 'failed', 'needs_you', 'stopped'];
export const PRESETS_KEY = 'watchPresets';
export const MAX_PRESETS = 10;
export const EVERY_KEY = 'watchEvery';
export const EVERY_DEFAULT = 60;
export const MODE_KEY = 'watchMode';
export const MAX_MATCH = 120;
export const isChange = w => w?.mode === 'change';
/** The way of checking you last picked: 'change' (no AI) or 'ai'. Nothing saved yet gives 'change'. */
export const cleanMode = raw => (raw === 'ai' ? 'ai' : 'change');
export async function loadLastMode() { return cleanMode((await chrome.storage.local.get(MODE_KEY))[MODE_KEY]); }
export async function saveLastMode(m) { const v = cleanMode(m); await chrome.storage.local.set({ [MODE_KEY]: v }); return v; }
export const SNAP_PREFIX = 'watchSnap:';
const snapKey = id => SNAP_PREFIX + id;
const dropSnap = id => chrome.storage.local.remove(snapKey(id)).catch(() => {});
export const DEFAULT_PRESETS = [
  { label: 'Agent finishes', guide: 'The agent (Claude Code or another assistant) has finished its task and is no longer running. Also tell me if it stops to ask me something.' },
  { label: 'CI passes or fails', guide: 'Every check or pipeline run has finished. Tell me whether they passed, or which one failed.' },
  { label: 'Deploy is live', guide: 'The deploy shows as live or ready and its link works.' },
  { label: 'Page changes', guide: 'Something meaningful changed on the page: a new comment or reply, a status change, a new result.' },
];

/** Your quick prompts, cleaned. Nothing stored yet gives the defaults; an empty list stays empty. */
export function cleanPresets(raw) {
  if (!Array.isArray(raw)) return DEFAULT_PRESETS.map(p => ({ ...p }));
  const seen = new Set();
  return raw.map(p => ({ label: String(p?.label || '').trim().slice(0, 40), guide: String(p?.guide || '').trim().slice(0, 600) }))
    .filter(p => p.label && p.guide && !seen.has(p.label.toLowerCase()) && seen.add(p.label.toLowerCase()))
    .slice(0, MAX_PRESETS);
}
export async function loadPresets() { return cleanPresets((await chrome.storage.local.get(PRESETS_KEY))[PRESETS_KEY]); }
export async function savePresets(list) { const out = cleanPresets(list); await chrome.storage.local.set({ [PRESETS_KEY]: out }); return out; }

/** The "Check every" you last picked, in seconds. Nothing saved yet (or a value no longer offered) gives 1 minute. */
export const cleanEvery = raw => (EVERY.includes(+raw) ? +raw : EVERY_DEFAULT);
export async function loadLastEvery() { return cleanEvery((await chrome.storage.local.get(EVERY_KEY))[EVERY_KEY]); }
export async function saveLastEvery(sec) { const v = cleanEvery(sec); await chrome.storage.local.set({ [EVERY_KEY]: v }); return v; }

/** How long a watcher keeps trying before it gives up, in seconds (0 = never). */
export const giveUpOf = w => w.giveUp ?? (w.until ? Math.round((w.until - w.created) / 1000) : 0);

const alarmName = id => `watch:${id}`;
export const idOfAlarm = name => (String(name).startsWith('watch:') ? name.slice(6) : null);

let chain = Promise.resolve();
/** Read-modify-write of the watcher list, one at a time in this context. */
function edit(fn) {
  const run = chain.then(async () => {
    const list = (await chrome.storage.local.get(WATCH_KEY))[WATCH_KEY] || [];
    const out = await fn(list);
    await chrome.storage.local.set({ [WATCH_KEY]: out });
    return out;
  });
  chain = run.catch(() => {});
  return run;
}
export async function listWatchers() { return (await chrome.storage.local.get(WATCH_KEY))[WATCH_KEY] || []; }

/** True when watcher `w` watches tab `t` (by id, or by address once Chrome gave the tab a new id after a restart). */
export const watchesTab = (w, t) => !!t && (w.tabId === t.id || (!!w.url && w.url === (t.url || t.pendingUrl)));

/**
 * Watchers saved before one watcher watched one tab had `tabIds` and `urls` lists. Each becomes one
 * watcher per tab, with the same words and settings; the first keeps its id (and its alarm). Returns
 * { list, added } where added are the new watchers that are still running (they need alarms).
 */
export function splitWatchers(list) {
  const out = [], added = [];
  for (const w of list || []) {
    if (!w || typeof w !== 'object') continue;
    if (!Array.isArray(w.tabIds) && !Array.isArray(w.urls)) { out.push(w); continue; }
    const { tabIds = [], urls = [], ...rest } = w;
    const n = Math.max(1, tabIds.length, urls.length);
    for (let i = 0; i < n; i++) {
      const one = { ...rest, id: i ? `${w.id}-${i}` : w.id, tabId: tabIds[i] ?? null, url: urls[i] || '' };
      if (i) { one.lastSig = ''; if (one.state === 'on') added.push(one); }
      out.push(one);
    }
  }
  return { list: out, added };
}

/** Split watchers saved by older versions (see splitWatchers), once. */
export async function migrateWatchers() {
  let added = [];
  const list = await listWatchers();
  if (!list.some(w => Array.isArray(w?.tabIds) || Array.isArray(w?.urls))) return;
  await edit(cur => { const r = splitWatchers(cur); added = r.added; return r.list; });
  for (const w of added) await schedule(w);
}
export const updateWatcher = (id, patch) => edit(list => list.map(w => (w.id === id ? { ...w, ...(typeof patch === 'function' ? patch(w) : patch) } : w)));

/** Write a stage verdict for a task (stage checks and watchers both do). */
let vchain = Promise.resolve();
export function writeVerdict(name, v) {
  const run = vchain.then(async () => {
    const all = (await chrome.storage.local.get(VERDICT_KEY))[VERDICT_KEY] || {};
    all[name] = v;
    // Keep the store small: the newest 200 tasks.
    const keep = Object.entries(all).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, 200);
    await chrome.storage.local.set({ [VERDICT_KEY]: Object.fromEntries(keep) });
  });
  vchain = run.catch(() => {});
  return run;
}

/**
 * Start watching one tab. w: { group, groupId, tabId, url, guide, kind, stage, every, giveUp, notify, askStage, move, pick }
 * for an AI watcher, or { mode: 'change', match, ignoreNumbers, repeat, pick, ... } for a change watcher (no guide needed).
 */
export async function startWatcher(w) {
  const now = Date.now();
  const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const rec = {
    id, group: w.group, groupId: w.groupId ?? null, tabId: w.tabId ?? null, url: String(w.url || ''), guide: String(w.guide || '').trim().slice(0, 600),
    kind: w.kind === 'stage' ? 'stage' : 'custom', stage: w.stage || null, every: cleanEvery(w.every),
    until: w.giveUp ? now + w.giveUp * 1000 : 0, giveUp: GIVE_UP.includes(w.giveUp) ? w.giveUp : (w.giveUp ? Math.round(w.giveUp) : 0), notify: w.notify !== false, askStage: !!w.askStage, move: !!w.move,
    state: 'on', reason: '', lastCheck: 0, lastSig: '', checks: 0, errors: 0, notified: '', created: now, since: now,
  };
  const pick = cleanPick(w.pick);
  if (pick) rec.pick = pick;
  if (w.mode === 'change') {
    const match = String(w.match || '').replace(/\s+/g, ' ').trim().slice(0, MAX_MATCH);
    Object.assign(rec, { mode: 'change', match, ignoreNumbers: !!w.ignoreNumbers, repeat: !!w.repeat, changes: 0, kind: 'custom', askStage: false, move: false, guide: changeGuide({ match, pick }) });
  }
  // A tab can have several watchers. A new one replaces one on the same tab that asks the same thing
  // (the same words, or a second "ready for the next stage" watcher), running or settled, and a task
  // keeps at most MAX_PER_TASK running across its tabs.
  const sameTab = x => (rec.tabId != null && x.tabId === rec.tabId) || (!!rec.url && x.url === rec.url);
  const same = x => x.group === rec.group && sameTab(x) && (rec.kind === 'stage' ? x.kind === 'stage' : x.kind === 'custom' && isChange(x) === isChange(rec) && x.guide === rec.guide);
  const dropped = [];
  await edit(list => {
    let out = list.filter(x => (same(x) ? (dropped.push(x.id), false) : true));
    const mine = out.filter(x => x.group === rec.group && x.state === 'on');
    for (const x of mine.slice(0, Math.max(0, mine.length - (MAX_PER_TASK - 1)))) { dropped.push(x.id); out = out.filter(y => y !== x); }
    // Keep the newest 50, never dropping a running watcher for a finished one.
    out = [...out, rec];
    while (out.length > 50) { const i = out.findIndex(x => x.state !== 'on'); out.splice(i < 0 ? 0 : i, 1); }
    return out;
  });
  for (const d of dropped) { await chrome.alarms.clear(alarmName(d)).catch(() => {}); await dropSnap(d); }
  await schedule(rec);
  return rec;
}
export async function stopWatcher(id, reason = 'Stopped by you.') {
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  await dropSnap(id);
  await updateWatcher(id, { state: 'stopped', reason, seen: true });
}
export async function removeWatcher(id) {
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  await dropSnap(id);
  await edit(list => list.filter(w => w.id !== id));
}
export const TAB_CLOSED = 'Its tab was closed.';
/**
 * Stop every running watcher on tab `tabId` (it was closed). Not when its window closes: Chrome may
 * reopen that window's tabs on the next start, and a watcher finds its tab again by address.
 */
export async function stopWatchersForTab(tabId, { isWindowClosing = false } = {}) {
  if (isWindowClosing) return [];
  const ids = (await listWatchers()).filter(w => w.state === 'on' && w.tabId === tabId).map(w => w.id);
  for (const id of ids) await stopWatcher(id, TAB_CLOSED);
  return ids;
}
/** Start a settled watcher again with the same words and tabs: it is blue and checking until it settles. */
export async function resumeWatcher(id) {
  const now = Date.now();
  let rec = null;
  await edit(list => list.map(w => {
    if (w.id !== id) return w;
    const g = giveUpOf(w);
    rec = { ...w, state: 'on', giveUp: g, until: g ? now + g * 1000 : 0, since: now, errors: 0, error: '', notified: '', seen: false };
    // A change watcher reads the page afresh and compares from there.
    if (isChange(w)) Object.assign(rec, { lastSig: '', changes: 0 });
    return rec;
  }));
  if (rec) await schedule(rec);
  return rec;
}
async function schedule(w) {
  await chrome.alarms.create(alarmName(w.id), { delayInMinutes: 0.1, periodInMinutes: Math.max(0.5, w.every / 60) });
}
/** Make sure every running watcher has its alarm (alarms don't always survive a browser restart). */
export async function ensureAlarms() {
  await migrateWatchers();
  const alarms = new Set((await chrome.alarms.getAll()).map(a => a.name));
  const list = await listWatchers();
  for (const w of list) {
    if (w.state === 'on' && !alarms.has(alarmName(w.id))) await schedule(w);
    if (w.state !== 'on' && alarms.has(alarmName(w.id))) await chrome.alarms.clear(alarmName(w.id));
  }
  // What settled or removed watchers read is no longer needed.
  const running = new Set(list.filter(w => w.state === 'on').map(w => snapKey(w.id)));
  const stale = Object.keys((await chrome.storage.local.get(null)) || {}).filter(k => k.startsWith(SNAP_PREFIX) && !running.has(k));
  if (stale.length) await chrome.storage.local.remove(stale);
}

/** The watcher's tab as it is now: by id, else by address (Chrome gives tabs new ids after a restart). Null when it's closed. */
async function watchedTab(w) {
  const all = await chrome.tabs.query({});
  return all.find(t => t.id === w.tabId) || (w.url ? all.find(t => (t.url || t.pendingUrl) === w.url) : null) || null;
}

/** Claim a check so two Tab Desk pages don't both run it. */
export async function claim(id, ms = 50000) {
  const locks = (await chrome.storage.local.get(LOCK_KEY))[LOCK_KEY] || {};
  if (locks[id] && Date.now() - locks[id] < ms) return false;
  locks[id] = Date.now();
  await chrome.storage.local.set({ [LOCK_KEY]: locks });
  return true;
}

const fmtTime = s => (s >= 3600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 60)} min`);

/**
 * Run one check of watcher `id`. Throws an AiError with code 'no-local' when the on-device model is the
 * engine and can't run here (the caller hands the check to a Tab Desk page). Returns the watcher.
 */
export async function runCheck(id, { notifyFn = notify, check = AI.watchCheck, read = AI.changeRead } = {}) {
  const w = (await listWatchers()).find(x => x.id === id);
  if (!w || w.state !== 'on') { await chrome.alarms.clear(alarmName(id)).catch(() => {}); return w; }
  const now = Date.now();
  if (w.until && now > w.until) {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    const reason = `Gave up after ${fmtTime(giveUpOf(w))} without it happening.`;
    if (w.notify) await notifyFn(w, `${w.group}: stopped watching`, reason);
    return updateWatcher(id, { state: 'stopped', reason });
  }
  const tab = await watchedTab(w);
  // Its tab is gone: stop quietly (you closed it), with no AI call.
  if (!tab) {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    return updateWatcher(id, { state: 'stopped', reason: TAB_CLOSED, lastCheck: now, seen: false });
  }
  if (isChange(w)) return changeStep(w, tab, now, { notifyFn, read });
  const tabs = [tab];
  const guide = w.kind === 'stage' ? `It is ready to move on to the next stage. The rule: ${w.guide}` : w.guide;
  let r;
  const snap = (await chrome.storage.local.get(snapKey(id)))[snapKey(id)] || '';
  try {
    r = await check({ name: w.group, guide, tabs, lastSig: w.lastSig, previous: w.reason, pick: w.pick || null, snap });
  } catch (e) {
    if (e?.code === 'no-local') throw e;
    return failed(w, e, now, notifyFn);
  }
  // Follow the tab: its id after a restart, its address when it navigates.
  const at = tab ? { tabId: tab.id, url: tab.url || tab.pendingUrl || w.url } : {};
  // How the page was read, for the Watch sheet: the picked element, a built-in reader or the whole page.
  const how = r.read ? { read: r.read, pickLost: r.pickLost || '' } : {};
  if (r.unchanged) return updateWatcher(id, { lastCheck: now, checks: w.checks + 1, errors: 0, error: r.note || '', ...at, ...how });
  const patch = { lastCheck: now, checks: w.checks + 1, errors: 0, error: '', lastSig: r.sig, reason: r.reason || w.reason, last: r.state, ...at, ...how };
  // What the AI saw this time, so the next check can tell it what changed.
  if (r.snap) await chrome.storage.local.set({ [snapKey(id)]: r.snap });
  const toVerdict = { met: 'ready', needs_you: 'needs_you' }[r.state];
  if (toVerdict && w.stage && (w.kind === 'stage' || w.askStage)) {
    await writeVerdict(w.group, { stage: w.stage, verdict: toVerdict, reason: r.reason, at: now, by: 'watch', ...(toVerdict === 'ready' && w.move ? { move: true } : {}) });
  }
  // The goal settled: done, failed or waiting for you. Stop checking until you start it again.
  if (r.state === 'met' || r.state === 'failed' || r.state === 'needs_you') {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    await dropSnap(id);
    const mins = Math.max(1, Math.round((now - (w.since || w.created)) / 60000));
    const title = { met: `${w.group}: done`, failed: `${w.group}: it failed`, needs_you: `${w.group}: needs you` }[r.state];
    const body = r.state === 'needs_you' ? `${r.reason || 'It is waiting for you.'} Watching is paused.` : `${r.reason || ''} Watched for ${mins} min, ${w.checks + 1} checks.`;
    if (w.notify) await notifyFn({ ...w, ...at, tabId: tab ? tab.id : null, state: r.state }, title, body.trim());
    return updateWatcher(id, { ...patch, state: r.state, notified: r.reason || '', seen: false });
  }
  return updateWatcher(id, patch);
}

/** Count an error; a few in a row stop the watcher. */
async function failed(w, e, now, notifyFn) {
  const errors = (w.errors || 0) + 1;
  if (errors >= MAX_ERRORS) {
    await chrome.alarms.clear(alarmName(w.id)).catch(() => {});
    if (w.notify) await notifyFn(w, `${w.group}: watching stopped`, e?.message || String(e));
    return updateWatcher(w.id, { state: 'stopped', reason: e?.message || String(e), errors, lastCheck: now });
  }
  return updateWatcher(w.id, { errors, lastCheck: now, error: e?.message || String(e) });
}

/**
 * One check of a change watcher: read the text, compare it with the last check, notify when it changed
 * (or started saying its words). No AI call, ever. The first check only notes what the text is.
 */
async function changeStep(w, tab, now, { notifyFn, read }) {
  const id = w.id;
  let r;
  try { r = await read(tab, { pick: w.pick || null }); } catch (e) { return failed(w, e, now, notifyFn); }
  const at = { tabId: tab.id, url: tab.url || tab.pendingUrl || w.url };
  const base = { lastCheck: now, checks: w.checks + 1, errors: 0, ...at };
  // Nothing to compare this time: the tab is asleep, or the picked part isn't on the page right now.
  if (r.unreadable) return updateWatcher(id, { ...base, error: 'Chrome has this tab asleep or unreadable. It checks again next time.' });
  if (r.pickLost) return updateWatcher(id, { ...base, read: 'picked', pickLost: r.pickLost, error: `The part you picked (${r.pickLost}) isn’t on the page right now.` });
  const opts = { ignoreNumbers: !!w.ignoreNumbers };
  const sig = fnv(changeText(r.text, opts));
  const first = !w.lastSig;
  const seen = { read: r.read || 'page', pickLost: '', error: '' };
  if (!first && sig === w.lastSig) return updateWatcher(id, { ...base, ...seen });
  const prev = first ? null : (await chrome.storage.local.get(snapKey(id)))[snapKey(id)] ?? '';
  const c = changeCheck({ prev, next: r.text, match: w.match || '', ignoreNumbers: opts.ignoreNumbers, repeat: !!w.repeat });
  await chrome.storage.local.set({ [snapKey(id)]: snapOf(r.text) });
  const patch = { ...base, ...seen, lastSig: sig, reason: c.reason || w.reason };
  if (!c.met) return updateWatcher(id, patch);
  const title = w.match ? `${w.group}: it says “${w.match.length > 40 ? `${w.match.slice(0, 39)}…` : w.match}”` : `${w.group}: changed`;
  const note = { ...w, ...at, state: 'met' };
  if (w.repeat) {
    const changes = (w.changes || 0) + 1;
    if (w.notify) await notifyFn(note, title, c.reason);
    return updateWatcher(id, { ...patch, changes, lastChange: now, notified: c.reason });
  }
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  await dropSnap(id);
  const mins = Math.max(1, Math.round((now - (w.since || w.created)) / 60000));
  if (w.notify) await notifyFn(note, title, `${c.reason} Watched for ${mins} min, ${w.checks + 1} checks.`);
  return updateWatcher(id, { ...patch, state: 'met', notified: c.reason, seen: false });
}

/**
 * A Chrome notification for a watcher. Clicking it switches to the watched tab. Its buttons are spelled
 * in its id (o = open the tab, r = keep watching), so a click knows what each one does.
 */
export async function notify(w, title, message) {
  const btns = `${w.tabId != null ? 'o' : ''}${w.state === 'needs_you' ? 'r' : ''}`;
  try {
    await chrome.notifications.create(`watch:${w.id}:${Date.now()}:${btns}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: String(title).slice(0, 120), message: String(message || '').slice(0, 300),
      priority: 2, buttons: [...btns].map(b => ({ title: b === 'o' ? 'Open the tab' : 'Keep watching' })),
    });
  } catch (e) { console.error('Notification failed', e); }
}
/** What button `index` of watcher notification `notificationId` does: 'open' or 'resume'. */
export function buttonOf(notificationId, index) {
  const b = (String(notificationId).split(':')[3] ?? 'o')[index];
  return b === 'r' ? 'resume' : 'open';
}
export const idOfNotification = notificationId => String(notificationId).split(':')[1];

/** Switch to a watcher's tab (from a notification click). */
export async function openWatched(notificationId) {
  const id = idOfNotification(notificationId);
  const w = (await listWatchers()).find(x => x.id === id);
  const t = w ? await watchedTab(w) : null;
  if (!t) return;
  await chrome.tabs.update(t.id, { active: true });
  await chrome.windows.update(t.windowId, { focused: true });
}
