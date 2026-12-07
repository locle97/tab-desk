import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// A small stand-in for the chrome APIs watch.js uses.
const store = {};
const alarms = new Map();
let tabs = [];
globalThis.chrome = {
  storage: { local: {
    get: async k => (k == null ? { ...store } : typeof k === 'string' ? { [k]: store[k] } : Object.fromEntries((k || []).map(x => [x, store[x]]))),
    set: async o => { Object.assign(store, JSON.parse(JSON.stringify(o))); },
    remove: async k => { delete store[k]; },
  }, onChanged: { addListener() {} } },
  alarms: { create: async (n, o) => { alarms.set(n, o); }, clear: async n => alarms.delete(n), getAll: async () => [...alarms].map(([name]) => ({ name })) },
  tabs: { query: async () => tabs },
  runtime: { getURL: p => p },
  permissions: { contains: async () => true },
};
const W = await import('../src/lib/watch.js');

beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; alarms.clear(); tabs = [{ id: 1, url: 'https://claude.ai/code/1', title: 'Claude' }]; });

const start = extra => W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', guide: 'Claude finished', every: 60, giveUp: 3600, ...extra });

test('a tab can have several watchers; the same question on the same tab replaces the older one', async () => {
  const a = await start();
  const b = await start({ guide: 'CI passed' });
  assert.deepEqual((await W.listWatchers()).map(w => w.id), [a.id, b.id], 'different words: both run');
  assert.equal(alarms.get(`watch:${b.id}`).periodInMinutes, 1);
  const c = await start({ guide: 'CI passed', every: 300 });
  assert.deepEqual((await W.listWatchers()).map(w => w.id), [a.id, c.id], 'same words: the new one replaces it');
  assert.ok(!alarms.has(`watch:${b.id}`));
  const s1 = await start({ kind: 'stage', guide: 'PR opened' });
  const s2 = await start({ kind: 'stage', guide: 'PR opened and green' });
  assert.deepEqual((await W.listWatchers()).map(w => w.id), [a.id, c.id, s2.id], 'one "ready for the next stage" watcher per task');
  assert.ok(!alarms.has(`watch:${s1.id}`));
  const other = await start({ group: 'Docs', guide: 'CI passed' });
  assert.equal((await W.listWatchers()).length, 4, 'other tasks are separate');
  const tab2 = await start({ tabId: 2, url: 'https://github.com/a/b/pull/1', guide: 'CI passed' });
  assert.equal((await W.listWatchers()).length, 5, 'the same words on another tab of the task is another watcher');
  assert.deepEqual([tab2.tabId, tab2.url], [2, 'https://github.com/a/b/pull/1']);
  assert.equal(tab2.tabIds, undefined, 'one watcher, one tab');
  for (let i = 0; i < 8; i++) await start({ guide: `thing ${i}` });
  assert.equal((await W.listWatchers()).filter(w => w.group === 'Pay').length, W.MAX_PER_TASK, 'at most MAX_PER_TASK per task, oldest dropped');
  assert.ok((await W.listWatchers()).some(w => w.id === other.id));
});

test('an unchanged page costs no AI call; met notifies, stops the alarm and marks the stage ready', async () => {
  const w = await start({ stage: 'build', askStage: true, move: true });
  const notes = [];
  let calls = 0;
  await W.runCheck(w.id, { notifyFn: async (_, t, m) => notes.push([t, m]), check: async () => { calls++; return { state: 'not_yet', reason: 'Running', sig: 's1' }; } });
  await W.runCheck(w.id, { notifyFn: async () => {}, check: async ({ lastSig }) => (lastSig === 's1' ? { unchanged: true, sig: 's1' } : assert.fail()) });
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.checks, cur.reason, calls], ['on', 2, 'Running', 1]);
  await W.runCheck(w.id, { notifyFn: async (_, t, m) => notes.push([t, m]), check: async () => ({ state: 'met', reason: 'PR #212 opened.', sig: 's2' }) });
  cur = (await W.listWatchers())[0];
  assert.equal(cur.state, 'met');
  assert.equal(alarms.has(`watch:${w.id}`), false);
  assert.equal(notes[0][0], 'Pay: done');
  assert.match(notes[0][1], /^PR #212 opened\. Watched for 1 min, 3 checks\.$/);
  const v = store[W.VERDICT_KEY].Pay;
  assert.deepEqual([v.stage, v.verdict, v.by, v.move], ['build', 'ready', 'watch', true]);
});

test('needs you notifies once and pauses; Keep watching resumes it; timeouts stop it', async () => {
  const w = await start();
  const notes = [];
  const n = async (x, t) => notes.push([t, x.state]);
  await W.runCheck(w.id, { notifyFn: n, check: async () => ({ state: 'needs_you', reason: 'Asks to approve', sig: 'a' }) });
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.reason, cur.seen], ['needs_you', 'Asks to approve', false]);
  assert.equal(alarms.has(`watch:${w.id}`), false, 'no more checks while it waits for you');
  await W.runCheck(w.id, { notifyFn: n, check: async () => assert.fail('a paused watcher is not checked') });
  assert.deepEqual(notes, [['Pay: needs you', 'needs_you']]);
  // Keep watching: blue again, same words, fresh time to give up, page signature kept.
  await W.updateWatcher(w.id, { until: 1, seen: true });
  const r = await W.resumeWatcher(w.id);
  assert.deepEqual([r.state, r.guide, r.lastSig, r.seen], ['on', 'Claude finished', 'a', false]);
  assert.ok(r.until > Date.now() + 3500 * 1000);
  assert.ok(alarms.has(`watch:${w.id}`));
  await W.updateWatcher(w.id, { until: Date.now() - 1 });
  await W.runCheck(w.id, { notifyFn: n, check: async () => assert.fail('no check after giving up') });
  cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.reason], ['stopped', 'Gave up after 1 h without it happening.']);
  assert.equal(notes.at(-1)[0], 'Pay: stopped watching');
});

test('failed settles red and stops; watching the same words again replaces the settled one', async () => {
  const w = await start();
  await W.runCheck(w.id, { notifyFn: async () => {}, check: async () => ({ state: 'failed', reason: 'Build broke', sig: 'x' }) });
  assert.equal((await W.listWatchers())[0].state, 'failed');
  assert.equal(alarms.has(`watch:${w.id}`), false);
  const again = await start();
  assert.deepEqual((await W.listWatchers()).map(x => [x.id, x.state]), [[again.id, 'on']]);
});

test('quick prompts: defaults until you save, cleaned, and an empty list stays empty', async () => {
  assert.deepEqual((await W.loadPresets()).map(p => p.label), W.DEFAULT_PRESETS.map(p => p.label));
  const out = await W.savePresets([{ label: ' PR approved ', guide: 'The PR is approved.' }, { label: 'pr approved', guide: 'dupe' }, { label: 'No words', guide: ' ' }, null]);
  assert.deepEqual(out, [{ label: 'PR approved', guide: 'The PR is approved.' }]);
  assert.deepEqual(await W.loadPresets(), out);
  await W.savePresets([]);
  assert.deepEqual(await W.loadPresets(), []);
  assert.equal(W.cleanPresets(Array.from({ length: 20 }, (_, i) => ({ label: `p${i}`, guide: 'x' }))).length, W.MAX_PRESETS);
});

test('notification buttons: open the tab, and Keep watching on a paused watcher', () => {
  assert.equal(W.buttonOf('watch:abc:1:or', 0), 'open');
  assert.equal(W.buttonOf('watch:abc:1:or', 1), 'resume');
  assert.equal(W.buttonOf('watch:abc:1:r', 0), 'resume');
  assert.equal(W.buttonOf('watch:abc:1', 0), 'open', 'older notifications only had Open');
  assert.equal(W.idOfNotification('watch:abc:1:or'), 'abc');
});

test('errors are counted and stop the watcher after a few in a row; the on-device case is handed over', async () => {
  const w = await start();
  const fail = async () => { throw Object.assign(new Error('Gemini is busy'), { code: 'rate' }); };
  for (let i = 0; i < W.MAX_ERRORS - 1; i++) await W.runCheck(w.id, { notifyFn: async () => {}, check: fail });
  assert.equal((await W.listWatchers())[0].state, 'on');
  await assert.rejects(W.runCheck(w.id, { notifyFn: async () => {}, check: async () => { throw Object.assign(new Error('x'), { code: 'no-local' }); } }), e => e.code === 'no-local');
  await W.runCheck(w.id, { notifyFn: async () => {}, check: fail });
  const cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.reason], ['stopped', 'Gemini is busy']);
});

test('a check claimed by one page is not run by another for a while', async () => {
  assert.equal(await W.claim('x'), true);
  assert.equal(await W.claim('x'), false);
});

test('a watcher follows its one tab: a new id after a restart, a new address when it navigates; a closed tab stops it', async () => {
  const w = await start();
  tabs = [{ id: 9, url: 'https://claude.ai/code/1' }]; // after a restart: same page, new id
  let seen = null;
  await W.runCheck(w.id, { notifyFn: async () => {}, check: async ({ tabs: t }) => { seen = t; return { state: 'not_yet', reason: 'Running', sig: 's' }; } });
  assert.deepEqual(seen.map(t => t.id), [9], 'found by address after Chrome gave it a new id');
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.tabId, cur.url], [9, 'https://claude.ai/code/1']);
  tabs = [{ id: 9, url: 'https://claude.ai/code/1/done' }];
  await W.runCheck(w.id, { notifyFn: async () => {}, check: async ({ tabs: t }) => { seen = t; return { state: 'not_yet', reason: 'Still', sig: 's2' }; } });
  cur = (await W.listWatchers())[0];
  assert.equal(cur.url, 'https://claude.ai/code/1/done', 'its address follows the tab');
  tabs = [{ id: 5, url: 'https://other.example/' }];
  await W.runCheck(w.id, { notifyFn: async () => {}, check: async () => assert.fail('never another tab, and no AI call once its tab is gone') });
  assert.deepEqual([(await W.listWatchers())[0].state, (await W.listWatchers())[0].reason], ['stopped', W.TAB_CLOSED]);
});

test('older watchers on several tabs become one watcher per tab, with the same words', async () => {
  const old = { id: 'w1', group: 'Pay', tabIds: [1, 2], urls: ['https://a/', 'https://b/'], guide: 'CI passed', kind: 'custom', every: 60, state: 'on', lastSig: 'sig', checks: 3, created: 1 };
  const settled = { id: 'w2', group: 'Pay', tabIds: [3, 4], urls: ['https://c/', 'https://d/'], guide: 'Deploy', state: 'met' };
  const single = { id: 'w3', group: 'Docs', tabIds: [7], urls: ['https://e/'], guide: 'x', state: 'on' };
  const fresh = { id: 'w4', group: 'Docs', tabId: 8, url: 'https://f/', guide: 'y', state: 'on' };
  const r = W.splitWatchers([old, settled, single, fresh, null]);
  assert.deepEqual(r.list.map(w => [w.id, w.tabId, w.url, w.guide, w.state]), [
    ['w1', 1, 'https://a/', 'CI passed', 'on'], ['w1-1', 2, 'https://b/', 'CI passed', 'on'],
    ['w2', 3, 'https://c/', 'Deploy', 'met'], ['w2-1', 4, 'https://d/', 'Deploy', 'met'],
    ['w3', 7, 'https://e/', 'x', 'on'], ['w4', 8, 'https://f/', 'y', 'on'],
  ]);
  assert.ok(r.list.every(w => !('tabIds' in w) && !('urls' in w)));
  assert.equal(r.list[0].lastSig, 'sig', 'the first keeps its page signature');
  assert.equal(r.list[1].lastSig, '', 'a split-off watcher checks its tab fresh');
  assert.deepEqual(r.added.map(w => w.id), ['w1-1'], 'only running split-offs need an alarm');

  store[W.WATCH_KEY] = [old, settled];
  await W.ensureAlarms();
  assert.deepEqual((await W.listWatchers()).map(w => w.id), ['w1', 'w1-1', 'w2', 'w2-1']);
  assert.ok(alarms.has('watch:w1') && alarms.has('watch:w1-1'));
  assert.ok(!alarms.has('watch:w2-1'), 'a settled watcher gets no alarm');
  await W.migrateWatchers();
  assert.equal((await W.listWatchers()).length, 4, 'migrating twice changes nothing');
});

test('watchesTab: by id, or by address', () => {
  const w = { tabId: 1, url: 'https://a/' };
  assert.equal(W.watchesTab(w, { id: 1, url: 'https://x/' }), true);
  assert.equal(W.watchesTab(w, { id: 2, url: 'https://a/' }), true);
  assert.equal(W.watchesTab(w, { id: 2, url: 'https://b/' }), false);
  assert.equal(W.watchesTab({ tabId: null, url: '' }, { id: 2, url: '' }), false);
  assert.equal(W.watchesTab(w, null), false);
});

test('closing a watcher’s tab stops it at once; a closing window doesn’t; a check that finds no tab stops without an AI call', async () => {
  const a = await start();
  const b = await start({ tabId: 2, url: 'https://github.com/a/b/pull/1', guide: 'CI passed' });
  assert.deepEqual(await W.stopWatchersForTab(1, { isWindowClosing: true }), [], 'the window may come back on the next start');
  assert.deepEqual(await W.stopWatchersForTab(1, { isWindowClosing: false }), [a.id]);
  const list = await W.listWatchers();
  assert.deepEqual(list.map(w => [w.id, w.state]), [[a.id, 'stopped'], [b.id, 'on']]);
  assert.equal(list[0].reason, W.TAB_CLOSED);
  assert.ok(!alarms.has(`watch:${a.id}`) && alarms.has(`watch:${b.id}`));
  tabs = [];
  await W.runCheck(b.id, { notifyFn: async () => assert.fail('no notification: you closed it'), check: async () => assert.fail('no AI call for a closed tab') });
  const cur = (await W.listWatchers()).find(w => w.id === b.id);
  assert.deepEqual([cur.state, cur.reason], ['stopped', W.TAB_CLOSED]);
  assert.ok(!alarms.has(`watch:${b.id}`));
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

test('a watcher keeps what the AI last saw to tell it what changed, passes its picked part, and lets go of both when it settles', async () => {
  const w = await start({ pick: { sels: ['#status', ''], label: 'div: “Status”' } });
  assert.deepEqual(w.pick, { sels: ['#status'], label: 'div: “Status”' });
  const seen = [];
  const check = r => async a => { seen.push({ pick: a.pick, snap: a.snap }); return r; };
  await W.runCheck(w.id, { notifyFn: async () => {}, check: check({ state: 'not_yet', reason: 'Building', sig: 's1', snap: 'Status: Building', read: 'picked' }) });
  assert.deepEqual(seen[0], { pick: { sels: ['#status'], label: 'div: “Status”' }, snap: '' });
  assert.equal(store[`watchSnap:${w.id}`], 'Status: Building');
  await W.runCheck(w.id, { notifyFn: async () => {}, check: check({ state: 'not_yet', reason: 'Building', sig: 's2', snap: 'Status: Building 2', read: 'page', pickLost: 'div: “Status”' }) });
  assert.equal(seen[1].snap, 'Status: Building');
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.read, cur.pickLost], ['page', 'div: “Status”']);
  await W.runCheck(w.id, { notifyFn: async () => {}, check: check({ state: 'met', reason: 'Ready', sig: 's3', snap: 'Status: Ready', read: 'picked' }) });
  assert.equal(store[`watchSnap:${w.id}`], undefined, 'settled: nothing kept');
  cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.pickLost], ['met', '']);
  const w2 = await start({ guide: 'other' });
  store[`watchSnap:${w2.id}`] = 'x';
  store['watchSnap:gone'] = 'y';
  await W.ensureAlarms();
  assert.deepEqual(Object.keys(store).filter(k => k.startsWith('watchSnap:')), [`watchSnap:${w2.id}`], 'only running watchers keep theirs');
  await W.removeWatcher(w2.id);
  assert.equal(store[`watchSnap:${w2.id}`], undefined);
});

test('a change watcher never asks the AI: first read is the baseline, a change notifies and settles', async () => {
  const w = await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', mode: 'change', every: 30, giveUp: 0, pick: { sels: ['#st'], label: 'span: “Status”' } });
  assert.equal(w.mode, 'change');
  assert.equal(w.guide, 'Any change in span: “Status”');
  const notes = [];
  const n = async (_, t, m) => notes.push([t, m]);
  const ai = async () => assert.fail('no AI call');
  let text = 'Building', picks = [];
  const read = async (_, { pick }) => { picks.push(pick); return { text, read: 'picked' }; };
  await W.runCheck(w.id, { notifyFn: n, check: ai, read });
  await W.runCheck(w.id, { notifyFn: n, check: ai, read });
  let cur = (await W.listWatchers())[0];
  assert.deepEqual([cur.state, cur.checks, notes.length], ['on', 2, 0]);
  assert.deepEqual(picks[0].sels, ['#st']);
  // The picked part is gone for a moment: nothing compared, no notification.
  await W.runCheck(w.id, { notifyFn: n, check: ai, read: async () => ({ pickLost: 'span: “Status”' }) });
  assert.match((await W.listWatchers())[0].error, /isn’t on the page/);
  text = 'Ready';
  await W.runCheck(w.id, { notifyFn: n, check: ai, read });
  cur = (await W.listWatchers())[0];
  assert.equal(cur.state, 'met');
  assert.equal(alarms.has(`watch:${w.id}`), false);
  assert.equal(notes[0][0], 'Pay: changed');
  assert.match(notes[0][1], /^Now “Ready” \(was “Building”\)\. Watched for/);
  assert.equal(store[W.SNAP_PREFIX + w.id], undefined);
});

test('a repeating change watcher notifies on every change and keeps going; words only when it starts saying them', async () => {
  const w = await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', mode: 'change', repeat: true, match: 'failed', every: 60 });
  const notes = [];
  let text = '0 failed';
  const run = () => W.runCheck(w.id, { notifyFn: async (_, t) => notes.push(t), check: async () => assert.fail('no AI'), read: async () => ({ text, read: 'page' }) });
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

test('change and AI watchers on the same tab are separate; the last way of checking is remembered', async () => {
  await start();
  await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', mode: 'change' });
  await W.startWatcher({ group: 'Pay', tabId: 1, url: 'https://claude.ai/code/1', mode: 'change' });
  assert.equal((await W.listWatchers()).length, 2);
  assert.equal(await W.loadLastMode(), 'change');
  await W.saveLastMode('ai');
  assert.equal(await W.loadLastMode(), 'ai');
});
