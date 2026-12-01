// Watchers: keep checking a task's tabs and notify you when what you asked for happens ("Claude
// finished", "CI passed", "the deploy is live"). Each watcher has your words, the tabs to read, how often
// to check and when to give up. A Chrome alarm wakes the service worker for every check; the AI is only
// asked when a watched page changed. When the on-device model can't run in the service worker, an open
// Tab Desk page runs the check instead (see background.js and board-ui.js).
//
// Stored in chrome.storage.local:
//   watchers:      [{ id, group, groupId, tabIds, urls, guide, kind: 'custom'|'stage', stage, every, until,
//                     notify, askStage, move, state: 'on'|'met'|'failed'|'stopped', reason, lastCheck,
//                     lastSig, checks, errors, notified, created }]
//   stageVerdicts: { [group name]: { stage, verdict, reason, at, by, move? } }  (also written by stage checks)

import * as AI from './ai.js';

export const WATCH_KEY = 'watchers';
export const VERDICT_KEY = 'stageVerdicts';
export const LOCK_KEY = 'watchLocks';
export const EVERY = [30, 60, 300, 900];           // seconds
export const GIVE_UP = [3600, 4 * 3600, 12 * 3600, 0]; // seconds, 0 = never
export const MAX_ERRORS = 5;
export const MAX_PER_TASK = 6;
export const PRESETS = {
  agent: { label: 'Agent finishes', guide: 'The agent (Claude Code or another assistant) has finished its task and is no longer running. Also tell me if it stops to ask me something.' },
  ci: { label: 'CI passes or fails', guide: 'Every check or pipeline run has finished. Tell me whether they passed, or which one failed.' },
  deploy: { label: 'Deploy is live', guide: 'The deploy shows as live or ready and its link works.' },
  change: { label: 'Page changes', guide: 'Something meaningful changed on the page: a new comment or reply, a status change, a new result.' },
};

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

/** Start watching. w: { group, groupId, tabIds, urls, guide, kind, stage, every, giveUp, notify, askStage, move }. */
export async function startWatcher(w) {
  const now = Date.now();
  const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const rec = {
    id, group: w.group, groupId: w.groupId ?? null, tabIds: w.tabIds || [], urls: w.urls || [], guide: String(w.guide || '').trim().slice(0, 600),
    kind: w.kind === 'stage' ? 'stage' : 'custom', stage: w.stage || null, every: EVERY.includes(w.every) ? w.every : 60,
    until: w.giveUp ? now + w.giveUp * 1000 : 0, notify: w.notify !== false, askStage: !!w.askStage, move: !!w.move,
    state: 'on', reason: '', lastCheck: 0, lastSig: '', checks: 0, errors: 0, notified: '', created: now,
  };
  // A task can have several watchers. A new one replaces only a running one that asks the same thing
  // (the same words, or a second "ready for the next stage" watcher), and a task keeps at most MAX_PER_TASK.
  const same = x => x.group === rec.group && x.state === 'on' && (rec.kind === 'stage' ? x.kind === 'stage' : x.kind === 'custom' && x.guide === rec.guide);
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
  for (const d of dropped) await chrome.alarms.clear(alarmName(d)).catch(() => {});
  await schedule(rec);
  return rec;
}
export async function stopWatcher(id, reason = 'Stopped by you.') {
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  await updateWatcher(id, { state: 'stopped', reason, seen: true });
}
export async function removeWatcher(id) {
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  await edit(list => list.filter(w => w.id !== id));
}
async function schedule(w) {
  await chrome.alarms.create(alarmName(w.id), { delayInMinutes: 0.1, periodInMinutes: Math.max(0.5, w.every / 60) });
}
/** Make sure every running watcher has its alarm (alarms don't always survive a browser restart). */
export async function ensureAlarms() {
  const alarms = new Set((await chrome.alarms.getAll()).map(a => a.name));
  for (const w of await listWatchers()) {
    if (w.state === 'on' && !alarms.has(alarmName(w.id))) await schedule(w);
    if (w.state !== 'on' && alarms.has(alarmName(w.id))) await chrome.alarms.clear(alarmName(w.id));
  }
}

/** The watcher's tabs as they are now: by id, else by address, within its group when it still exists. */
async function watchedTabs(w) {
  const all = await chrome.tabs.query({});
  const byId = all.filter(t => w.tabIds.includes(t.id));
  if (byId.length) return byId;
  return all.filter(t => w.urls.includes(t.url || t.pendingUrl));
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
export async function runCheck(id, { notifyFn = notify, check = AI.watchCheck } = {}) {
  const w = (await listWatchers()).find(x => x.id === id);
  if (!w || w.state !== 'on') { await chrome.alarms.clear(alarmName(id)).catch(() => {}); return w; }
  const now = Date.now();
  if (w.until && now > w.until) {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    const reason = `Gave up after ${fmtTime((w.until - w.created) / 1000)} without it happening.`;
    if (w.notify) await notifyFn(w, `${w.group}: stopped watching`, reason);
    return updateWatcher(id, { state: 'stopped', reason });
  }
  const tabs = await watchedTabs(w);
  const guide = w.kind === 'stage' ? `It is ready to move on to the next stage. The rule: ${w.guide}` : w.guide;
  let r;
  try {
    r = await check({ name: w.group, guide, tabs, lastSig: w.lastSig, previous: w.reason });
  } catch (e) {
    if (e?.code === 'no-local') throw e;
    const errors = (w.errors || 0) + 1;
    if (errors >= MAX_ERRORS) {
      await chrome.alarms.clear(alarmName(id)).catch(() => {});
      if (w.notify) await notifyFn(w, `${w.group}: watching stopped`, e?.message || String(e));
      return updateWatcher(id, { state: 'stopped', reason: e?.message || String(e), errors, lastCheck: now });
    }
    return updateWatcher(id, { errors, lastCheck: now, error: e?.message || String(e) });
  }
  const tabIds = tabs.map(t => t.id);
  const urls = tabs.map(t => t.url || t.pendingUrl || '');
  if (r.unchanged) return updateWatcher(id, { lastCheck: now, checks: w.checks + 1, errors: 0, error: r.note || '', tabIds, urls });
  const patch = { lastCheck: now, checks: w.checks + 1, errors: 0, error: '', lastSig: r.sig, reason: r.reason || w.reason, last: r.state, tabIds, urls };
  const toVerdict = { met: 'ready', needs_you: 'needs_you' }[r.state];
  if (toVerdict && w.stage && (w.kind === 'stage' || w.askStage)) {
    await writeVerdict(w.group, { stage: w.stage, verdict: toVerdict, reason: r.reason, at: now, by: 'watch', ...(toVerdict === 'ready' && w.move ? { move: true } : {}) });
  }
  if (r.state === 'met' || r.state === 'failed') {
    await chrome.alarms.clear(alarmName(id)).catch(() => {});
    const mins = Math.max(1, Math.round((now - w.created) / 60000));
    if (w.notify) await notifyFn({ ...w, tabIds }, r.state === 'met' ? `${w.group}: done` : `${w.group}: it failed`, `${r.reason || ''} Watched for ${mins} min, ${w.checks + 1} checks.`.trim());
    return updateWatcher(id, { ...patch, state: r.state });
  }
  if (r.state === 'needs_you' && w.notified !== r.reason) {
    if (w.notify) await notifyFn({ ...w, tabIds }, `${w.group}: needs you`, r.reason || 'It is waiting for you.');
    patch.notified = r.reason;
  }
  return updateWatcher(id, patch);
}

/** A Chrome notification for a watcher. Clicking it switches to the watched tab. */
export async function notify(w, title, message) {
  try {
    await chrome.notifications.create(`watch:${w.id}:${Date.now()}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: String(title).slice(0, 120), message: String(message || '').slice(0, 300),
      priority: 2, buttons: w.tabIds?.length ? [{ title: 'Open the tab' }] : [],
    });
  } catch (e) { console.error('Notification failed', e); }
}

/** Switch to a watcher's first tab (from a notification click). */
export async function openWatched(notificationId) {
  const id = String(notificationId).split(':')[1];
  const w = (await listWatchers()).find(x => x.id === id);
  const tabs = w ? await watchedTabs(w) : [];
  const t = tabs[0];
  if (!t) return;
  await chrome.tabs.update(t.id, { active: true });
  await chrome.windows.update(t.windowId, { focused: true });
}
