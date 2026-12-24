import test from 'node:test';
import assert from 'node:assert/strict';

// A small chrome with storage that tells its listeners, tab groups and a helper that starts runs.
const store = { local: {}, session: {} };
const area = name => ({
  get: async k => structuredClone(k == null ? store[name] : Object.fromEntries((Array.isArray(k) ? k : typeof k === 'object' ? Object.keys(k) : [k]).filter(x => x in store[name]).map(x => [x, store[name][x]]))),
  set: async o => { await new Promise(r => setTimeout(r, 1)); Object.assign(store[name], structuredClone(o)); },
});
let groups = [], tabs = [];
const started = [];
globalThis.chrome = {
  storage: { local: area('local'), session: area('session'), sync: area('local') },
  tabGroups: { query: async () => groups },
  tabs: { query: async ({ groupId }) => tabs.filter(t => t.groupId === groupId) },
  alarms: { create: async () => {}, clear: async () => {} },
  permissions: { contains: async () => true, request: async () => true },
  runtime: {
    lastError: null, getURL: x => x,
    connectNative: () => {
      let heard = () => {};
      return {
        disconnect() {}, onDisconnect: { addListener() {} }, onMessage: { addListener: f => { heard = f; } },
        postMessage: msg => {
          if (msg.type === 'agent-start') started.push(msg.run);
          const run = { id: msg.run?.id, status: 'running', cwd: msg.run?.folder, steps: [] };
          setTimeout(() => heard({ ok: true, run }), 2);
        },
      };
    },
  },
};
const WR = await import('../src/lib/work-run.js');
const reset = () => { store.local = {}; store.session = {}; started.length = 0; groups = [{ id: 1, title: 'Checkout' }, { id: 2, title: 'Billing' }]; tabs = []; };
const A = { id: 1, name: 'Checkout' }, B = { id: 2, name: 'Billing' };
const item = name => Object.values(store.local.workItems || {}).find(i => i.name === name);

test('each card has one item, also when asked for at once, and keeps its folder', async () => {
  reset();
  const [a, b, c] = await Promise.all([WR.itemFor(A), WR.itemFor(A), WR.itemFor(B)]);
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, c.id);
  await WR.setFolder(A, ' /code/web ');
  assert.deepEqual([item('Checkout').folder, (await WR.itemFor(A)).folder, Object.keys(store.local.workItems).length], ['/code/web', '/code/web', 2]);
});

test('a renamed group keeps its item, stage and runs; after a restart the item is found by name', async () => {
  reset();
  const { id } = await WR.itemFor(A);
  store.local.boardGroups = { Checkout: { stage: 'review', placed: true } };
  store.local.agentRuns = [{ id: 'r1', group: 'Checkout', groupId: 1, itemId: id, status: 'running' }];
  await WR.pump();
  groups[0].title = 'Checkout v2';
  await WR.groupRenamed(groups[0]);
  assert.equal(item('Checkout v2').id, id);
  assert.equal(store.local.agentRuns[0].group, 'Checkout v2');
  assert.equal(store.local.boardGroups['Checkout v2'].stage, 'review');
  store.session = {};
  groups = [{ id: 77, title: 'Checkout v2' }];
  await WR.pump();
  assert.deepEqual(store.session.workLinks, { 77: id });
});

test('to-dos from before retire: nothing starts, their runs go to the card, the words are kept', async () => {
  reset();
  const todos = [
    { id: 't1', text: 'Get it green', agentId: 'ci-fixer', state: 'done', checked: true, runId: 'r1' },
    { id: 't2', text: 'Find out why', agentId: 'investigator', state: 'working', runId: 'r2' },
    { id: 't3', text: 'Next', agentId: 'ci-fixer', state: 'queued', folder: '/code/web' },
    { id: 't4', text: 'Mine', agentId: '', state: 'open' }];
  store.local.workItems = { i1: { id: 'i1', name: 'Checkout', folder: '/code/web', todos, notes: [{ who: 'CI fixer', text: 'x' }], updated: Date.now() }, i2: { id: 'i2', name: 'Billing', folder: '', todos: [], notes: [], updated: Date.now() } };
  store.local.agentRuns = [{ id: 'r1', group: 'Checkout', todoId: 't1', status: 'done', endedAt: 5 }, { id: 'r2', group: 'Checkout', todoId: 't2', status: 'running' }, { id: 'r3', group: 'Billing', status: 'done', endedAt: 5 }];
  await Promise.all([WR.pump(), WR.pump()]);
  assert.equal(started.length, 0);
  const [r1, r2, r3] = store.local.agentRuns;
  assert.deepEqual([r1.itemId, r1.resolvedAt > 5, r2.itemId, r2.resolvedAt], ['i1', true, 'i1', undefined], 'one you had checked stays off the card');
  assert.equal(r3.itemId, undefined);
  const { i1, i2 } = store.local.workItems;
  assert.deepEqual([i1.oldTodos, 'todos' in i1, 'notes' in i1, i1.folder], [todos, false, false, '/code/web']);
  assert.deepEqual(['todos' in i2, 'oldTodos' in i2], [false, false]);
  const before = structuredClone(store.local);
  await WR.pump();
  assert.deepEqual(store.local, before, 'only once');
});
