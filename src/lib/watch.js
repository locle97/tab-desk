// Watchers: keep checking one tab and notify you when its text changes. There is no AI: each check
// reads the text the watcher watches (the part of the page you picked, else the part saved on your page
// rule, a built-in reader's parts or the whole page, see reading.js), compares it with the last check and
// notifies when it changed, or when it starts saying `match`. Each watcher watches exactly one tab; a tab
// can have several watchers, and a task (tab group) shows each one on its tab's row. A Chrome alarm wakes
// the service worker for every check, even with Tab Desk closed.
//
// Stored in chrome.storage.local:
//   watchers:      [{ id, group, groupId, tabId, url, guide, mode: 'change', match, ignoreNumbers, repeat,
//                     pick, every, until, giveUp, notify, state, reason, lastCheck, lastSig, checks, changes,
//                     errors, notified, seen, created, since }]
//   watchEvery:    seconds, the "Check every" you last picked (the default for a new watcher)
//   watchSnap:<id> the text a running watcher read at its last check, to say what changed (reading.js)
//   stageVerdicts: { [group name]: { stage, verdict, reason, at, by, move? } }  (written by stage checks)
//
// pick: { sels, label }, the element you picked on its page (the Watch button opens the picker): it then
// reads only that element. read: how its last check read the page ('picked', a built-in reader's id, or
// 'page'); pickLost: the picked element wasn't found then. ignoreNumbers: numbers and times don't count
// as a change. repeat: it keeps watching after it notifies (changes counts them) instead of settling.
// Its guide is generated (changeGuide) so the board shows what it watches.
//
// A watcher is 'on' (checking, shown blue) until it settles: 'met' (it changed, green) or 'stopped' (gave
// up, too many errors, its tab closed, or you stopped it). A settled watcher checks no more;
// resumeWatcher() starts it again. Its mark shows until it is `seen`: you looked at its tab (viewedTab) or
// dismissed it. Watchers that asked the AI (removed) are dropped once (migrateWatchers).

import { changeRead } from './ai.js';
import { cleanPick, fnv } from './ai-core.js';
import { changeCheck, changeText, changeGuide, snapOf } from './reading.js';

export const WATCH_KEY = 'watchers';
export const VERDICT_KEY = 'stageVerdicts';
export const EVERY = [30, 60, 300, 900];           // seconds
export const GIVE_UP = [3600, 4 * 3600, 12 * 3600, 0]; // seconds, 0 = never
export const MAX_ERRORS = 5;
export const MAX_PER_TASK = 6;
export const SETTLED = ['met', 'failed', 'needs_you', 'stopped'];
export const EVERY_KEY = 'watchEvery';
export const EVERY_DEFAULT = 60;
export const MAX_MATCH = 120;
export const GIVE_UP_DEFAULT = 4 * 3600;
/** Every watcher compares text now; old ones that asked the AI have no mode: 'change'. */
export const isChange = w => w?.mode === 'change';
export const SNAP_PREFIX = 'watchSnap:';
const snapKey = id => SNAP_PREFIX + id;
const dropSnap = id => chrome.storage.local.remove(snapKey(id)).catch(() => {});
/** The "Check every" you last picked, in seconds. Nothing saved yet (or a value no longer offered) gives 1 minute. */
export const cleanEvery = raw => (EVERY.includes(+raw) ? +raw : EVERY_DEFAULT);
export async function loadLastEvery() { return cleanEvery((await chrome.storage.local.get(EVERY_KEY))[EVERY_KEY]); }
export async function saveLastEvery(sec) { const v = cleanEvery(sec); await chrome.storage.local.set({ [EVERY_KEY]: v }); return v; }

/** How long a watcher keeps trying before it gives up, in seconds (0 = never). */
export const giveUpOf = w => w.giveUp ?? (w.until ? Math.round((w.until - w.created) / 1000) : 0);

const alarmName = id => `watch:${id}`;
export const idOfAlarm = name => (String(name).startsWith('watch:') ? name.slice(6) : null);

let chain = Promise.resolve();
/**
 * Read-modify-write of the watcher list, one at a time in this context. `fn` returns the new list, or
 * null to leave it as it is (nothing is written, so a stale copy can't undo another page's change).
 */
function edit(fn) {
  const run = chain.then(async () => {
    const list = (await chrome.storage.local.get(WATCH_KEY))[WATCH_KEY] || [];
    const out = await fn(list);
    if (out === null) return list;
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
 * Watchers that asked the AI (every watcher before the text compare, including the old ones that watched
 * several tabs) are gone: AI watching was removed. Returns { list, dropped } where dropped are their ids.
 */
export function dropAiWatchers(list) {
  const keep = [], dropped = [];
  for (const w of list || []) {
    if (!w || typeof w !== 'object') continue;
    if (isChange(w) && !Array.isArray(w.tabIds) && !Array.isArray(w.urls)) keep.push(w);
    else if (w.id) dropped.push(w.id);
  }
  return { list: keep, dropped };
}

/** Drop watchers that asked the AI (see dropAiWatchers), with their alarms and what they read. */
export async function migrateWatchers() {
  if (dropAiWatchers(await listWatchers()).dropped.length === 0) return [];
  let dropped = [];
  await edit(cur => { const r = dropAiWatchers(cur); dropped = r.dropped; return r.list; });
  for (const id of dropped) { await chrome.alarms.clear(alarmName(id)).catch(() => {}); await dropSnap(id); }
  return dropped;
}
/** Change one watcher. A watcher that is gone (removed or replaced on another page meanwhile) stays gone. */
export const updateWatcher = (id, patch) => edit(list => (list.some(w => w.id === id) ? list.map(w => (w.id === id ? { ...w, ...(typeof patch === 'function' ? patch(w) : patch) } : w)) : null));

/** You have seen tab `t`: what its settled watchers show (Changed, Stopped…) goes away, with the card's green border. */
export function markTabSeen(t) {
  const news = w => w.state !== 'on' && !w.seen && watchesTab(w, t);
  return edit(list => (list.some(news) ? list.map(w => (news(w) ? { ...w, seen: true } : w)) : null));
}
/** True when `t` is the tab you are looking at: the visible one, in the window in front. */
async function lookingAt(t) {
  if (!t?.active) return false;
  return !!(await chrome.windows.get(t.windowId).catch(() => null))?.focused;
}
/** A tab became the visible one ({ tabId }), or a window came to the front ({ windowId }): when you now look at a tab, it is seen. */
export async function viewedTab({ tabId, windowId }) {
  if (tabId == null && windowId < 0) return; // Chrome lost the focus
  const t = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : (await chrome.tabs.query({ active: true, windowId }))[0];
  if (await lookingAt(t)) await markTabSeen(t);
}

/** Write a stage verdict for a task (the board's stage checks). */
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
 * Start watching one tab for a change. w: { group, groupId, tabId, url, pick, match, ignoreNumbers, repeat,
 * every, giveUp, notify, replaces }. Every field but group and the tab is optional. replaces: the id of a
 * watcher this one takes the place of (the Watch sheet's Update), in the same write.
 */
export async function startWatcher(w) {
  const now = Date.now();
  const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const pick = cleanPick(w.pick);
  const match = String(w.match || '').replace(/\s+/g, ' ').trim().slice(0, MAX_MATCH);
  const giveUp = w.giveUp === undefined ? GIVE_UP_DEFAULT : (GIVE_UP.includes(w.giveUp) ? w.giveUp : (w.giveUp ? Math.round(w.giveUp) : 0));
  const rec = {
    id, group: w.group, groupId: w.groupId ?? null, tabId: w.tabId ?? null, url: String(w.url || ''), guide: changeGuide({ match, pick }),
    mode: 'change', match, ignoreNumbers: !!w.ignoreNumbers, repeat: !!w.repeat, every: cleanEvery(w.every),
    until: giveUp ? now + giveUp * 1000 : 0, giveUp, notify: w.notify !== false,
    state: 'on', reason: '', lastCheck: 0, lastSig: '', checks: 0, changes: 0, errors: 0, notified: '', created: now, since: now,
  };
  if (pick) rec.pick = pick;
  // A tab can have several watchers. A new one replaces one on the same tab that watches the same thing
  // (the same part and words), running or settled, and a task keeps at most MAX_PER_TASK running across its tabs.
  const sameTab = x => (rec.tabId != null && x.tabId === rec.tabId) || (!!rec.url && x.url === rec.url);
  const same = x => x.group === rec.group && sameTab(x) && x.guide === rec.guide;
  const dropped = [];
  await edit(list => {
    let out = list.filter(x => (same(x) || (w.replaces && x.id === w.replaces) ? (dropped.push(x.id), false) : true));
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
/** Start a settled watcher again on the same part of the same tab: it is blue and checking until it settles. */
export async function resumeWatcher(id) {
  const now = Date.now();
  let rec = null;
  await edit(list => list.map(w => {
    if (w.id !== id) return w;
    const g = giveUpOf(w);
    // It reads the page afresh and compares from there.
    rec = { ...w, state: 'on', giveUp: g, until: g ? now + g * 1000 : 0, since: now, errors: 0, error: '', notified: '', seen: false, lastSig: '', changes: 0 };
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

const fmtTime = s => (s >= 3600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 60)} min`);

/** Run one check of watcher `id` (see changeStep). Returns the watcher. */
export async function runCheck(id, { notifyFn = notify, read = changeRead } = {}) {
  const w = (await listWatchers()).find(x => x.id === id);
  if (!w || w.state !== 'on') { await chrome.alarms.clear(alarmName(id)).catch(() => {}); return w; }
  const now = Date.now();
  if (w.until && now > w.until) {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    const reason = `Gave up after ${fmtTime(giveUpOf(w))} without a change.`;
    if (w.notify) await notifyFn(w, `${w.group}: stopped watching`, reason);
    return updateWatcher(id, { state: 'stopped', reason });
  }
  const tab = await watchedTab(w);
  // Its tab is gone: stop quietly (you closed it).
  if (!tab) {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    return updateWatcher(id, { state: 'stopped', reason: TAB_CLOSED, lastCheck: now, seen: false });
  }
  return changeStep(w, tab, now, { notifyFn, read });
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
 * One check: read the text, compare it with the last check, notify when it changed (or started saying
 * its words). No AI call, ever. The first check only notes what the text is.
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
  // Changed right in front of you: there is nothing left to point out.
  return updateWatcher(id, { ...patch, state: 'met', notified: c.reason, seen: await lookingAt(await chrome.tabs.get(tab.id).catch(() => null)) });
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
