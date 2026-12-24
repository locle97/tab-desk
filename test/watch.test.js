import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// A small stand-in for the chrome APIs watch.js uses.
const store = {};
const alarms = new Map();
let tabs = [];
let focusedWindow = null; // the window in front, or null when Chrome isn't the app in front
globalThis.chrome = {
  storage: { local: {
    get: async k => (k == null ? { ...store } : typeof k === 'string' ? { [k]: store[k] } : Object.fromEntries((k || []).map(x => [x, store[x]]))),
    set: async o => { Object.assign(store, JSON.parse(JSON.stringify(o))); },
    remove: async k => { delete store[k]; },
  }, onChanged: { addListener() {} } },
  alarms: { create: async (n, o) => { alarms.set(n, o); }, clear: async n => alarms.delete(n), getAll: async () => [...alarms].map(([name]) => ({ name })) },
  tabs: { query: async (q = {}) => tabs.filter(t => Object.entries(q).every(([k, v]) => t[k] === v)), get: async id => { const t = tabs.find(x => x.id === id); if (!t) throw new Error('No tab'); return t; } },
  windows: { get: async id => ({ id, focused: id === focusedWindow }) },
  runtime: { getURL: p => p },
  permissions: { contains: async () => true },
};
const W = await import('../src/lib/watch.js');

beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; alarms.clear(); focusedWindow = null; tabs = [{ id: 1, url: 'https://claude.ai/code/1', title: 'Claude' }]; });

const start = extra => W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', every: 60, giveUp: 3600, ...extra });
const reader = (get = () => 'Building') => async () => ({ text: get(), read: 'page' });

test('every watcher compares text: defaults, and the guide says what it watches', async () => {
  const w = await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1' });
  assert.deepEqual([w.mode, w.guide, w.giveUp, w.notify, w.every, w.repeat, w.match], ['change', 'Any change on the page', W.GIVE_UP_DEFAULT, true, 60, false, '']);
  assert.ok(w.until > Date.now() + 3.9 * 3600 * 1000, 'gives up after 4 hours by default');
  assert.equal((await W.startWatcher({ group: 'Pay', tabId: 1, url: 'u', giveUp: 0 })).until, 0, 'Never');
  for (const k of ['kind', 'askStage', 'move', 'stage']) assert.equal(k in w, false, `no ${k}: that was for the AI`);
});

test('a tab can have several watchers; the same part and words on the same tab replaces the older one', async () => {
  const a = await start();
  const b = await start({ match: 'passed' });
  assert.deepEqual((await W.listWatchers()).map(w => w.id), [a.id, b.id], 'different words: both run');
  assert.equal(alarms.get(`watch:${b.id}`).periodInMinutes, 1);
  const c = await start({ match: 'passed', every: 300 });
  assert.deepEqual((await W.listWatchers()).map(w => w.id), [a.id, c.id], 'same words: the new one replaces it');
  assert.ok(!alarms.has(`watch:${b.id}`));
  const p = await start({ pick: { sels: ['#st'], label: 'span: “Status”' } });
  assert.equal((await W.listWatchers()).length, 3, 'a picked part is another watcher');
  assert.equal(p.guide, 'Any change in span: “Status”');
  const other = await start({ group: 'Docs', match: 'passed' });
  assert.equal((await W.listWatchers()).length, 4, 'other tasks are separate');
  const tab2 = await start({ tabId: 2, url: 'https://github.com/a/b/pull/1', match: 'passed' });
  assert.equal((await W.listWatchers()).length, 5, 'the same words on another tab of the task is another watcher');
  assert.deepEqual([tab2.tabId, tab2.url], [2, 'https://github.com/a/b/pull/1']);
  for (let i = 0; i < 8; i++) await start({ match: `thing ${i}` });
  assert.equal((await W.listWatchers()).filter(w => w.group === 'Pay').length, W.MAX_PER_TASK, 'at most MAX_PER_TASK per task, oldest dropped');
  assert.ok((await W.listWatchers()).some(w => w.id === other.id));
});

test('a settled watcher checks no more; Watch again compares from now; timeouts stop it', async () => {
  const w = await start();
  const notes = [];
  const n = async (x, t) => notes.push(t);
  let text = 'Building';
  await W.runCheck(w.id, { notifyFn: n, read: reader(() => text) });
  text = 'Ready';
  await W.runCheck(w.id, { notifyFn: n, read: reader(() => text) });
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.seen, notes], ['met', false, ['Pay: changed']]);
  assert.equal(alarms.has(`watch:${w.id}`), false);
  await W.runCheck(w.id, { notifyFn: n, read: async () => assert.fail('a settled watcher is not checked') });
  await W.updateWatcher(w.id, { until: 1, seen: true });
  const r = await W.resumeWatcher(w.id);
  assert.deepEqual([r.state, r.lastSig, r.seen, r.changes], ['on', '', false, 0]);
  assert.ok(r.until > Date.now() + 3500 * 1000);
  assert.ok(alarms.has(`watch:${w.id}`));
  await W.updateWatcher(w.id, { until: Date.now() - 1 });
  await W.runCheck(w.id, { notifyFn: n, read: async () => assert.fail('no check after giving up') });
  cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.reason], ['stopped', 'Gave up after 1 h without a change.']);
  assert.equal(notes.at(-1), 'Pay: stopped watching');
  const again = await start();
  assert.deepEqual((await W.listWatchers()).map(x => [x.id, x.state]), [[again.id, 'on']], 'watching the same again replaces the settled one');
});

test('errors are counted and stop the watcher after a few in a row', async () => {
  const w = await start();
  const fail = async () => { throw Object.assign(new Error('Watching needs page access.'), { code: 'access' }); };
  for (let i = 0; i < W.MAX_ERRORS - 1; i++) await W.runCheck(w.id, { notifyFn: async () => {}, read: fail });
  assert.equal((await W.listWatchers())[0].state, 'on');
  await W.runCheck(w.id, { notifyFn: async () => {}, read: fail });
  const cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.reason], ['stopped', 'Watching needs page access.']);
});

test('a watcher follows its one tab: a new id after a restart, a new address when it navigates; a closed tab stops it', async () => {
  const w = await start();
  tabs = [{ id: 9, url: 'https://claude.ai/code/1' }]; // after a restart: same page, new id
  let seen = null;
  await W.runCheck(w.id, { notifyFn: async () => {}, read: async t => { seen = t; return { text: 'a', read: 'page' }; } });
  assert.equal(seen.id, 9, 'found by address after Chrome gave it a new id');
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.tabId, cur.url], [9, 'https://claude.ai/code/1']);
  tabs = [{ id: 9, url: 'https://claude.ai/code/1/done' }];
  await W.runCheck(w.id, { notifyFn: async () => {}, read: async () => ({ text: 'a', read: 'page' }) });
  cur = (await W.listWatchers())[0];
  assert.equal(cur.url, 'https://claude.ai/code/1/done', 'its address follows the tab');
  tabs = [{ id: 5, url: 'https://other.example/' }];
  await W.runCheck(w.id, { notifyFn: async () => {}, read: async () => assert.fail('never another tab') });
  assert.deepEqual([(await W.listWatchers())[0].state, (await W.listWatchers())[0].reason], ['stopped', W.TAB_CLOSED]);
});

test('watchers that asked the AI are dropped once, with their alarms and what they read', async () => {
  const ai = { id: 'w1', group: 'Pay', tabId: 1, url: 'https://a/', guide: 'CI passed', kind: 'custom', every: 60, state: 'on' };
  const stage = { id: 'w2', group: 'Pay', tabId: 2, url: 'https://b/', guide: 'PR opened', kind: 'stage', state: 'met' };
  const multi = { id: 'w3', group: 'Docs', tabIds: [7, 8], urls: ['https://e/', 'https://f/'], guide: 'x', state: 'on' };
  const change = { id: 'w4', group: 'Docs', tabId: 8, url: 'https://f/', mode: 'change', guide: 'Any change on the page', state: 'on' };
  assert.deepEqual(W.dropAiWatchers([ai, stage, multi, change, null]), { list: [change], dropped: ['w1', 'w2', 'w3'] });
  store[W.WATCH_KEY] = [ai, stage, multi, change];
  store['watchSnap:w1'] = 'old';
  alarms.set('watch:w1', {});
  await W.ensureAlarms();
  assert.deepEqual((await W.listWatchers()).map(w => w.id), ['w4']);
  assert.ok(!alarms.has('watch:w1') && alarms.has('watch:w4'));
  assert.equal(store['watchSnap:w1'], undefined);
  assert.deepEqual(await W.migrateWatchers(), [], 'migrating twice changes nothing');
});

test('closing a watcher’s tab stops it at once; a closing window doesn’t; a check that finds no tab stops quietly', async () => {
  const a = await start();
  const b = await start({ tabId: 2, url: 'https://github.com/a/b/pull/1' });
  assert.deepEqual(await W.stopWatchersForTab(1, { isWindowClosing: true }), [], 'the window may come back on the next start');
  assert.deepEqual(await W.stopWatchersForTab(1, { isWindowClosing: false }), [a.id]);
  const list = await W.listWatchers();
  assert.deepEqual(list.map(w => [w.id, w.state]), [[a.id, 'stopped'], [b.id, 'on']]);
  assert.equal(list[0].reason, W.TAB_CLOSED);
  assert.ok(!alarms.has(`watch:${a.id}`) && alarms.has(`watch:${b.id}`));
  tabs = [];
  await W.runCheck(b.id, { notifyFn: async () => assert.fail('no notification: you closed it'), read: async () => assert.fail('no read for a closed tab') });
  const cur = (await W.listWatchers()).find(w => w.id === b.id);
  assert.deepEqual([cur.state, cur.reason], ['stopped', W.TAB_CLOSED]);
  assert.ok(!alarms.has(`watch:${b.id}`));
});

test('what a running watcher read is kept to say what changed, and let go of when it settles or is removed', async () => {
  const w = await start();
  let text = 'Status: Building';
  await W.runCheck(w.id, { notifyFn: async () => {}, read: reader(() => text) });
  assert.equal(store[`watchSnap:${w.id}`], 'Status: Building');
  text = 'Status: Ready';
  await W.runCheck(w.id, { notifyFn: async () => {}, read: reader(() => text) });
  assert.equal(store[`watchSnap:${w.id}`], undefined, 'settled: nothing kept');
  const w2 = await start({ match: 'other' });
  store[`watchSnap:${w2.id}`] = 'x';
  store['watchSnap:gone'] = 'y';
  await W.ensureAlarms();
  assert.deepEqual(Object.keys(store).filter(k => k.startsWith('watchSnap:')), [`watchSnap:${w2.id}`], 'only running watchers keep theirs');
  await W.removeWatcher(w2.id);
  assert.equal(store[`watchSnap:${w2.id}`], undefined);
});

test('notification buttons: open the tab, and Keep watching on a paused watcher', () => {
  assert.equal(W.buttonOf('watch:abc:1:or', 0), 'open');
  assert.equal(W.buttonOf('watch:abc:1:or', 1), 'resume');
  assert.equal(W.buttonOf('watch:abc:1:r', 0), 'resume');
  assert.equal(W.buttonOf('watch:abc:1', 0), 'open', 'older notifications only had Open');
  assert.equal(W.idOfNotification('watch:abc:1:or'), 'abc');
});

test('watchesTab: by id, or by address', () => {
  const w = { tabId: 1, url: 'https://a/' };
  assert.equal(W.watchesTab(w, { id: 1, url: 'https://x/' }), true);
  assert.equal(W.watchesTab(w, { id: 2, url: 'https://a/' }), true);
  assert.equal(W.watchesTab(w, { id: 2, url: 'https://b/' }), false);
  assert.equal(W.watchesTab({ tabId: null, url: '' }, { id: 2, url: '' }), false);
  assert.equal(W.watchesTab(w, null), false);
});

test('the last picked check interval is remembered; 1 minute until one is saved', async () => {
  assert.equal(await W.loadLastEvery(), 60, 'nothing saved: 1 minute');
  assert.equal(await W.saveLastEvery(300), 300);
  assert.equal(await W.loadLastEvery(), 300, 'the saved 5 minutes comes back');
  assert.equal(store[W.EVERY_KEY], 300);
  await W.saveLastEvery(900);
  assert.equal(await W.loadLastEvery(), 900, 'the newest pick wins');
  store[W.EVERY_KEY] = 42;
  assert.equal(await W.loadLastEvery(), 60, 'a value no longer offered falls back to 1 minute');
  assert.equal(W.cleanEvery('300'), 300);
  assert.equal(W.cleanEvery(undefined), 60);
});

test('a change watcher never asks the AI: first read is the baseline, a change notifies and settles', async () => {
  const w = await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', every: 30, giveUp: 0, pick: { sels: ['#st'], label: 'span: “Status”' } });
  assert.equal(w.mode, 'change');
  assert.equal(w.guide, 'Any change in span: “Status”');
  const notes = [];
  const n = async (_, t, m) => notes.push([t, m]);
  let text = 'Building', picks = [];
  const read = async (_, { pick }) => { picks.push(pick); return { text, read: 'picked' }; };
  await W.runCheck(w.id, { notifyFn: n, read });
  await W.runCheck(w.id, { notifyFn: n, read });
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.checks, notes.length], ['on', 2, 0]);
  assert.deepEqual(picks[0].sels, ['#st']);
  // The picked part is gone for a moment: nothing compared, no notification.
  await W.runCheck(w.id, { notifyFn: n, read: async () => ({ pickLost: 'span: “Status”' }) });
  assert.match((await W.listWatchers())[0].error, /isn’t on the page/);
  text = 'Ready';
  await W.runCheck(w.id, { notifyFn: n, read });
  cur = (await W.listWatchers())[0];
  assert.equal(cur.state, 'met');
  assert.equal(alarms.has(`watch:${w.id}`), false);
  assert.equal(notes[0][0], 'Pay: changed');
  assert.match(notes[0][1], /^Now “Ready” \(was “Building”\)\. Watched for/);
  assert.equal(store[W.SNAP_PREFIX + w.id], undefined);
});

test('a repeating change watcher notifies on every change and keeps going; words only when it starts saying them', async () => {
  const w = await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', repeat: true, match: 'failed', every: 60 });
  const notes = [];
  let text = '0 failed';
  const run = () => W.runCheck(w.id, { notifyFn: async (_, t) => notes.push(t), read: async () => ({ text, read: 'page' }) });
  await run();
  assert.deepEqual(notes, ['Pay: it says “failed”'], 'already says it');
  text = '1 failed'; await run();
  assert.equal(notes.length, 1, 'still says it: no news');
  text = 'all passed'; await run();
  text = '2 failed'; await run();
  const cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.changes, notes.length], ['on', 2, 2]);
  assert.ok(alarms.has(`watch:${w.id}`));
});


test('Update replaces a watcher in one write; a check on a watcher that is gone writes nothing', async () => {
  const a = await start();
  const b = await start({ replaces: a.id, match: 'ready' });
  assert.deepEqual((await W.listWatchers()).map(w => w.id), [b.id]);
  assert.ok(!alarms.has(`watch:${a.id}`) && alarms.has(`watch:${b.id}`));
  const before = JSON.stringify(store[W.WATCH_KEY]);
  await W.updateWatcher(a.id, { checks: 9 });
  assert.equal(JSON.stringify(store[W.WATCH_KEY]), before, 'a stale update doesn’t bring it back or drop the new one');
});

/** A watcher on tab 1 that has seen a change. */
async function changed(extra) {
  const w = await start(extra);
  for (const text of ['Building', 'Ready']) await W.runCheck(w.id, { notifyFn: async () => {}, read: reader(() => text) });
  return (await W.listWatchers()).find(x => x.id === w.id);
}
const seenOf = async id => !!(await W.listWatchers()).find(w => w.id === id).seen;

test('viewing a tab clears what its settled watchers show; running ones and other tabs stay', async () => {
  tabs = [{ id: 1, url: 'https://claude.ai/code/1', windowId: 5, active: false }, { id: 2, url: 'https://b.test/', windowId: 5, active: true }];
  focusedWindow = 5;
  const met = await changed();
  const other = await start({ match: 'rolled back' });
  const elsewhere = await changed({ tabId: 1, match: '', group: 'Docs' });
  await W.updateWatcher(elsewhere.id, { tabId: 3, url: 'https://c.test/' });
  assert.equal(await seenOf(met.id), false, 'it changed in the background: shown');
  await W.viewedTab({ tabId: 2 });
  assert.equal(await seenOf(met.id), false, 'you looked at another tab');
  tabs[0].active = true; tabs[1].active = false;
  await W.viewedTab({ tabId: 1 });
  assert.equal(await seenOf(met.id), true);
  assert.equal(await seenOf(elsewhere.id), false);
  const run = (await W.listWatchers()).find(w => w.id === other.id);
  assert.deepEqual([run.state, !!run.seen], ['on', false], 'a running watcher keeps running');
});

test('a tab in a window behind another counts as viewed once its window comes to the front', async () => {
  tabs = [{ id: 1, url: 'https://claude.ai/code/1', windowId: 5, active: true }];
  const met = await changed();
  await W.viewedTab({ tabId: 1 });
  assert.equal(await seenOf(met.id), false, 'its window is not in front');
  await W.viewedTab({ windowId: -1 });
  assert.equal(await seenOf(met.id), false, 'you left Chrome');
  focusedWindow = 5;
  await W.viewedTab({ windowId: 5 });
  assert.equal(await seenOf(met.id), true);
});

test('a change on the tab you are looking at is already seen', async () => {
  tabs = [{ id: 1, url: 'https://claude.ai/code/1', windowId: 5, active: true }];
  focusedWindow = 5;
  const met = await changed();
  assert.deepEqual([met.state, met.seen], ['met', true]);
});
