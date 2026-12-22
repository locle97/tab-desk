import test from 'node:test';
import assert from 'node:assert/strict';
import { newItem, newTodo, findItem, forgetItems, parseTodo, mentionAt, matchAgents, syncItem, planQueue, waitReason, teamTask, teamState, toCheck, progressOf, FORGET_MS, START_LIMIT_MS } from '../src/lib/work.js';
import { finishOf, buildSystem, notification, cleanAgents } from '../src/lib/agents.js';

const agents = [{ id: 'ci', name: 'CI fixer', level: 'push' }, { id: 'pr', name: 'PR', level: 'push' }, { id: 'baby', name: 'PR babysitter', level: 'push' }, { id: 'inv', name: 'Investigator', level: 'read' }];
const item = (id, todos, o = {}) => ({ ...newItem(id), id, ...o, todos: todos.map((t, i) => ({ ...newTodo(t), id: `${id}${i}`, queuedAt: i + 1, folder: '/code/app', ...t })) });
const q = (agentId, o = {}) => ({ agentId, agentName: agents.find(a => a.id === agentId)?.name || '', state: 'queued', ...o });

test('parseTodo: the mention names the agent and leaves the text; no mention is yours', () => {
  assert.deepEqual([parseTodo('Get it green @ci fixer', agents).text, parseTodo('Get it green @ci fixer', agents).agent.id], ['Get it green', 'ci']);
  assert.equal(parseTodo('@PR babysitter until merged', agents).agent.id, 'baby', 'the longest name wins');
  assert.deepEqual(parseTodo('@Investigator', agents), { text: '', agent: agents[3] }, 'text is optional');
  assert.deepEqual(parseTodo('Mail bob@pr.com about it', agents), { text: 'Mail bob@pr.com about it', agent: null });
  assert.deepEqual(parseTodo('Pick the wording @me', agents), { text: 'Pick the wording', agent: null });
  assert.equal(parseTodo('@PRs are open', agents).agent, null, 'only whole names');
  assert.equal(parseTodo('Bump @types/node then @CI fixer', agents).agent.id, 'ci');
});

test('mentionAt: what you are typing after @, until the name is written', () => {
  assert.deepEqual(mentionAt('Fix it @ci', 10, agents), { from: 7, query: 'ci' });
  assert.deepEqual(mentionAt('@', 1, agents), { from: 0, query: '' });
  assert.equal(mentionAt('a@b', 3, agents), null);
  assert.equal(mentionAt('@CI fixer now', 13, agents), null);
  assert.deepEqual(matchAgents('fix', agents).map(a => a.id), ['ci'], 'any word of the name');
  assert.deepEqual(matchAgents('pr', agents).map(a => a.id), ['pr', 'baby']);
  assert.equal(matchAgents('', agents).length, 4);
});

test('findItem: the linked item, else by name unless another open group has it', () => {
  const items = { a: { ...newItem('Same'), id: 'a' }, b: { ...newItem('Old name'), id: 'b' } };
  const groups = [{ id: 1, name: 'Same' }, { id: 2, name: 'Same' }, { id: 3, name: 'New name' }];
  const links = { 1: 'a', 3: 'b' };
  assert.equal(findItem(items, links, groups[0], groups).id, 'a');
  assert.equal(findItem(items, links, groups[1], groups), null, 'a second card with the same name has its own');
  assert.equal(findItem(items, links, groups[2], groups).id, 'b', 'a rename keeps the item');
  assert.equal(findItem(items, {}, { id: 9, name: 'Same' }, [{ id: 9 }]).id, 'a', 'after a restart, by name');
});

test('forgetItems keeps open and recent items', () => {
  const now = Date.now(), old = now - FORGET_MS - 1;
  assert.deepEqual(Object.keys(forgetItems({ a: { updated: old }, b: { updated: old }, c: { updated: now } }, { 1: 'a' }, now)), ['a', 'c']);
});

test('syncItem follows the run: working, question, done with a note, not done, dismissed', () => {
  const i = item('i', [{ agentId: 'ci', agentName: 'CI fixer', state: 'starting', startedAt: Date.now() }]);
  const run = { id: 'r1', todoId: 'i0', name: 'CI fixer', status: 'running' };
  const w = syncItem(i, [run]);
  assert.deepEqual([w.todos[0].state, w.todos[0].runId], ['working', 'r1'], 'found by its to-do even when the link was not saved');
  assert.equal(syncItem(w, [run]), w, 'nothing changed: the same object');
  assert.deepEqual([syncItem(w, [{ ...run, status: 'needs_you', question: 'Which key?' }]).todos[0]].map(t => [t.state, t.error])[0], ['ask', 'Which key?']);
  const d = syncItem(w, [{ ...run, status: 'done', result: 'Green: https://x/1\n\nNOTE FOR THE TEAM: The clock was faked.' }]);
  assert.equal(d.todos[0].state, 'done');
  assert.equal(toCheck(d).length, 1);
  assert.deepEqual(d.notes.map(n => [n.who, n.text]), [['CI fixer', 'The clock was faked.']]);
  const seen = { ...d, todos: [{ ...d.todos[0], checked: true }] };
  assert.equal(syncItem(seen, [{ ...run, status: 'done', result: 'Green: https://x/1\n\nNOTE FOR THE TEAM: The clock was faked.' }]), seen);
  assert.equal(syncItem(seen, [run]).todos[0].checked, false, 'asked for more: to check again');
  const n = syncItem(w, [{ ...run, status: 'done', result: 'I tried.\nNOT DONE: no access to the runner' }]).todos[0];
  assert.deepEqual([n.state, n.error], ['failed', 'no access to the runner']);
  assert.equal(syncItem(w, []).todos[0].state, 'failed');
  assert.equal(syncItem(d, []).todos[0].state, 'done', 'dismissing a finished run keeps the tick');
});

test('syncItem: a start that never became a run is given up; your ticks stay', () => {
  const now = Date.now();
  const i = item('i', [{ agentId: 'ci', state: 'starting', startedAt: now - START_LIMIT_MS - 1 }, { agentId: 'ci', state: 'done', manual: true, runId: 'x' }]);
  const s = syncItem(i, [{ id: 'x', status: 'running' }], now);
  assert.deepEqual(s.todos.map(t => t.state), ['failed', 'done']);
});

test('planQueue: agents that edit take turns in a folder; read-only ones and other folders do not wait', () => {
  const items = { a: item('a', [q('ci')]), b: item('b', [q('ci', { queuedAt: 5 }), q('inv', { queuedAt: 6 }), q('ci', { queuedAt: 7, folder: '/code/web/' })]) };
  assert.deepEqual(planQueue(items, [], agents).map(x => x.todoId), ['a0', 'b1', 'b2']);
  assert.equal(waitReason({ ...items, a: item('a', [q('ci', { state: 'starting' })]) }, [], agents, items.b, items.b.todos[0]).why, 'folder');
  const run = { id: 'r', status: 'running', name: 'PR babysitter', level: 'push', folder: '~/app', cwd: '/code/app' };
  assert.deepEqual(planQueue(items, [run], agents).map(x => x.todoId), ['b1', 'b2'], 'a run you delegated counts too');
  assert.match(waitReason(items, [run], agents, items.a, items.a.todos[0]).text, /PR babysitter/);
  items.a.todos[0].anyway = true;
  assert.ok(planQueue(items, [run], agents).some(x => x.todoId === 'a0'), 'start anyway');
});

test('planQueue: after waits for the to-do above; five at most; a deleted agent is let through to fail', () => {
  const chain = item('c', [q('inv', { state: 'working' }), q('inv', { after: true }), { agentId: '', state: 'open' }, q('inv', { after: true })]);
  assert.deepEqual(planQueue({ c: chain }, [], agents), []);
  assert.match(waitReason({ c: chain }, [], agents, chain, chain.todos[3]).text, /you to tick/);
  chain.todos[0].state = 'done';
  assert.deepEqual(planQueue({ c: chain }, [], agents).map(x => x.todoId), ['c1']);
  const many = item('m', Array.from({ length: 7 }, () => q('inv')));
  assert.equal(planQueue({ m: many }, [{ status: 'running', level: 'read' }], agents).length, 4);
  assert.equal(planQueue({ x: item('x', [q('gone')]) }, [], agents).length, 1);
});

test('teamTask: the to-do, goal, tabs, what teammates found and the other to-dos', () => {
  const i = item('i', [{ agentId: 'ci', agentName: 'CI fixer', state: 'done', text: 'Get it green' }, { agentId: 'inv', agentName: 'Investigator', state: 'starting', text: 'Why?' }, { text: 'Pick wording' }],
    { name: 'Checkout', goal: 'Total is right', notes: [{ who: 'CI fixer', todoId: 'i0', text: 'Rounds twice' }, { who: 'Investigator', todoId: 'i1', text: 'mine' }] });
  const t = teamTask({ item: i, todo: i.todos[1], text: 'Why?', stage: 'Build', items: [{ kind: 'tab', title: 'Cart', url: 'https://shop.test' }] });
  assert.match(t, /^# Your to-do\nWhy\?/);
  assert.match(t, /Goal: Total is right\nStage: Build/);
  assert.match(t, /“Cart” https:\/\/shop\.test/);
  assert.match(t, /- CI fixer: Rounds twice/);
  assert.doesNotMatch(t, /: mine/);
  assert.match(t, /- \[done\] CI fixer: Get it green\n- \[not started\] The person: Pick wording/);
});

test('finishOf reads the note and the reason it is not done, with or without Markdown', () => {
  assert.deepEqual(finishOf('All good.\n**NOTE FOR THE TEAM:** use Node 22'), { summary: 'All good.', note: 'use Node 22', notDone: '' });
  assert.equal(finishOf('- NOT DONE: the runner is down').notDone, 'the runner is down');
  assert.equal(finishOf('It is not done yet').notDone, '');
  assert.equal(finishOf('Just this.').note, 'Just this.');
  assert.match(notification({ name: 'CI fixer', group: 'X', status: 'done', result: 'NOT DONE: no key' }).title, /couldn’t finish/);
});

test('team rules only go to agents on a to-do; the starters include a Deployer that asks first', () => {
  const a = cleanAgents(null).find(x => x.id === 'deployer');
  assert.match(a.instructions, /needs the person’s yes/);
  assert.match(buildSystem(a, { team: true }), /NOTE FOR THE TEAM/);
  assert.doesNotMatch(buildSystem(a), /NOTE FOR THE TEAM/);
});

test('teamState and progress', () => {
  const s = teamState(agents, [{ agentId: 'ci', status: 'running' }, { agentId: 'ci', status: 'running' }, { agentId: 'inv', status: 'needs_you' }]);
  assert.deepEqual(s.map(x => [x.state, x.count]), [['working', 2], ['ready', 0], ['ready', 0], ['ask', 1]]);
  assert.deepEqual(progressOf(item('p', [{ state: 'done' }, {}])), { done: 1, total: 2 });
  assert.deepEqual(progressOf(null), { done: 0, total: 0 });
});
