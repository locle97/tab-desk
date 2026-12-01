import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// A small stand-in for the chrome APIs watch.js uses.
const store = {};
const alarms = new Map();
let tabs = [];
globalThis.chrome = {
  storage: { local: {
    get: async k => (typeof k === 'string' ? { [k]: store[k] } : Object.fromEntries((k || []).map(x => [x, store[x]]))),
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

const start = extra => W.startWatcher({ group: 'Pay', tabIds: [1], urls: ['https://claude.ai/code/1'], guide: 'Claude finished', every: 60, giveUp: 3600, ...extra });

test('a task can have several watchers; the same question replaces the older one', async () => {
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
