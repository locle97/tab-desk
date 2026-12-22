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
let failStart = '';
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
          if (msg.type === 'agent-start' && !failStart) started.push(msg.run);
          const run = { id: msg.run?.id, status: 'running', cwd: msg.run?.folder, steps: [] };
          setTimeout(() => heard(failStart ? { ok: false, message: failStart } : { ok: true, run }), 2);
        },
      };
    },
  },
};
const WR = await import('../src/lib/work-run.js');
const { cleanAgents } = await import('../src/lib/agents.js');
const team = cleanAgents(null);
const ci = team.find(a => a.id === 'ci-fixer'), inv = team.find(a => a.id === 'investigator');
const reset = () => { store.local = {}; store.session = {}; started.length = 0; failStart = ''; groups = [{ id: 1, title: 'Checkout' }, { id: 2, title: 'Billing' }]; tabs = [{ id: 11, groupId: 1, url: 'https://github.com/acme/web/pull/7', title: 'PR 7' }]; };
const A = { id: 1, name: 'Checkout' }, B = { id: 2, name: 'Billing' };
const item = name => Object.values(store.local.workItems || {}).find(i => i.name === name);
const states = name => item(name).todos.map(t => t.state);
const finish = (n, result, status = 'done') => { store.local.agentRuns = store.local.agentRuns.map(r => (r.id === started[n].id ? { ...r, status, result, endedAt: Date.now() } : r)); };

test('two cards at once: the queue starts one editing agent per folder, then the next, with goal, tab and notes', async () => {
  reset();
  await Promise.all([WR.setGoal(A, 'Total is right'), WR.addTodo(A, { text: 'Get it green', agent: ci, folder: '/code/web' }), WR.addTodo(A, { text: 'Pick wording' })]);
  await WR.addTodo(A, { agent: inv, start: 'after', folder: '/code/web' });
  await WR.addTodo(B, { text: 'Fix billing', agent: ci, folder: '/code/web' });
  assert.equal(item('Checkout').goal, 'Total is right');
  assert.equal(item('Checkout').todos.length, 3, 'nothing lost when written at once');
  await Promise.all([WR.pump(), WR.pump(), WR.pump()]);
  assert.equal(started.length, 1);
  assert.match(started[0].task, /Get it green[\s\S]*Goal: Total is right[\s\S]*acme\/web/);
  assert.match(started[0].system, /NOTE FOR THE TEAM/);
  assert.deepEqual([...states('Checkout'), ...states('Billing')], ['working', 'open', 'queued', 'queued']);
  finish(0, 'Green.\nNOTE FOR THE TEAM: use the fake clock');
  await WR.pump();
  assert.deepEqual([...states('Checkout'), ...states('Billing')], ['done', 'open', 'queued', 'working'], 'the next one in the folder starts; “after” waits for your own to-do');
  await WR.tickTodo(A, item('Checkout').todos[1].id, true);
  await WR.pump();
  assert.equal(started.length, 3);
  assert.match(started[2].task, /CI fixer: use the fake clock/);
  assert.match(started[2].task, /pull/i, 'a to-do without words is about the card’s tab');
});

test('a start that fails says why, and can be started again', async () => {
  reset();
  await WR.addTodo(A, { text: 'x', agent: ci });
  await WR.pump();
  assert.match(item('Checkout').todos[0].error, /folder/);
  failStart = 'That folder isn’t there.';
  await WR.queueTodo(A, item('Checkout').todos[0].id, { folder: '/nope' });
  await WR.pump();
  assert.deepEqual([states('Checkout')[0], item('Checkout').todos[0].error], ['failed', 'That folder isn’t there.']);
  await WR.addTodo(A, { text: 'y', agent: { id: 'gone', name: 'Gone' }, folder: '/x' });
  await WR.pump();
  assert.match(item('Checkout').todos[1].error, /isn’t on your team/);
});

test('a renamed group keeps its to-dos, stage and runs; after a restart the item is found by name', async () => {
  reset();
  await WR.addTodo(A, { text: 'x', agent: ci, folder: '/w' });
  store.local.boardGroups = { Checkout: { stage: 'review', placed: true } };
  await WR.pump();
  groups[0].title = 'Checkout v2';
  await WR.groupRenamed(groups[0]);
  assert.equal(states('Checkout v2')[0], 'working');
  assert.equal(store.local.agentRuns[0].group, 'Checkout v2');
  assert.equal(store.local.boardGroups['Checkout v2'].stage, 'review');
  store.session = {};
  groups = [{ id: 77, title: 'Checkout v2' }];
  await WR.pump();
  assert.deepEqual(store.session.workLinks, { 77: item('Checkout v2').id });
});

test('a run you delegated shows as a to-do; ticking, rewriting and removing', async () => {
  reset();
  await WR.addRunTodo(A, { id: 'r9', agentId: ci.id, name: ci.name, folder: '/w' }, 'Fix it');
  await WR.addRunTodo(A, { id: 'r9', agentId: ci.id, name: ci.name, folder: '/w' }, 'Fix it');
  assert.equal(item('Checkout').todos.length, 1);
  const id = item('Checkout').todos[0].id;
  await WR.tickTodo(A, id, true); await WR.removeTodo(A, id);
  assert.deepEqual(states('Checkout'), ['working'], 'a working to-do is stopped first');
  await WR.addTodo(A, { text: 'mine' });
  const mine = item('Checkout').todos[1].id;
  await WR.rewriteTodo(A, mine, { text: 'theirs', agent: inv });
  assert.equal(item('Checkout').todos[1].agentName, 'Investigator');
  await WR.removeTodo(A, mine);
  assert.equal(item('Checkout').todos.length, 1);
});
