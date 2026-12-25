import test from 'node:test';
import assert from 'node:assert/strict';
import { newItem, findItem, forgetItems, parseMention, mentionAt, matchAgents, runningNow, editorIn, teamLine, FORGET_MS, treeIn, treeName, placeFits, withTree, withoutTree, withInFolder } from '../src/lib/work.js';
import { finishOf, notification, cleanAgents } from '../src/lib/agents.js';

const agents = [{ id: 'ci', name: 'CI fixer', level: 'push' }, { id: 'pr', name: 'PR', level: 'push' }, { id: 'baby', name: 'PR babysitter', level: 'push' }, { id: 'inv', name: 'Investigator', level: 'read' }];

test('parseMention: the mention names the agent and leaves the text; no mention is yours', () => {
  assert.deepEqual([parseMention('Get it green @ci fixer', agents).text, parseMention('Get it green @ci fixer', agents).agent.id], ['Get it green', 'ci']);
  assert.equal(parseMention('@PR babysitter until merged', agents).agent.id, 'baby', 'the longest name wins');
  assert.deepEqual(parseMention('@Investigator', agents), { text: '', agent: agents[3] }, 'text is optional');
  assert.deepEqual(parseMention('Mail bob@pr.com about it', agents), { text: 'Mail bob@pr.com about it', agent: null });
  assert.deepEqual(parseMention('Pick the wording @me', agents), { text: 'Pick the wording', agent: null });
  assert.equal(parseMention('@PRs are open', agents).agent, null, 'only whole names');
  assert.equal(parseMention('Bump @types/node then @CI fixer', agents).agent.id, 'ci');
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

test('editorIn: the agent that may edit in a folder; readers and other folders don’t count', () => {
  const busy = runningNow([{ status: 'running', name: 'Investigator', level: 'read', folder: '/code/app' }, { status: 'done', name: 'Deployer', level: 'push', folder: '/code/app' }, { status: 'running', name: 'CI fixer', level: 'push', folder: '~/web/', cwd: '/code/web' }]);
  assert.equal(busy.length, 2);
  assert.equal(editorIn(busy, '/code/app'), undefined);
  assert.equal(editorIn(busy, '/code/web/').name, 'CI fixer');
  assert.equal(editorIn(busy, '~/web').name, 'CI fixer');
  assert.equal(editorIn(busy, ''), null);
});

test('finishOf reads the reason it is not done, with or without Markdown', () => {
  assert.deepEqual(finishOf('All good.\n**NOTE FOR THE TEAM:** use Node 22'), { summary: 'All good.', notDone: '' }, 'a line older instructions asked for is left out');
  assert.equal(finishOf('- NOT DONE: the runner is down').notDone, 'the runner is down');
  assert.equal(finishOf('It is not done yet').notDone, '');
  assert.match(notification({ name: 'CI fixer', group: 'X', status: 'done', result: 'NOT DONE: no key' }).title, /couldn’t finish/);
});

test('the starters include a Deployer that asks first', () => {
  const a = cleanAgents(null).find(x => x.id === 'deployer');
  assert.match(a.instructions, /needs the person’s yes/);
});

test('teamLine: what needs you first, then done, then working; a finished agent is ready too', () => {
  const run = (agentId, status, x = {}) => ({ agentId, status, ...x });
  const { busy, ready } = teamLine(agents, [run('ci', 'running'), run('ci', 'running'), run('inv', 'done'), run('inv', 'needs_you')]);
  assert.deepEqual(busy.map(x => [x.agent.id, x.state, x.runs.length]), [['inv', 'ask', 1], ['inv', 'done', 1], ['ci', 'working', 2]]);
  assert.ok(!ready.some(a => ['ci', 'inv'].includes(a.id)));
  const done = teamLine(agents, [run('ci', 'done')]);
  assert.equal(done.busy[0].state, 'done');
  assert.equal(done.ready.length, agents.length);
  // Seen, stopped or resolved work is not on the line.
  assert.deepEqual(teamLine(agents, [run('ci', 'done', { seen: true }), run('ci', 'failed'), run('inv', 'needs_you', { resolvedAt: 9, endedAt: 5 })]).busy, []);
});

test('a card’s worktree: its name, which sessions go on in it, and switching to the folder and back', () => {
  assert.equal(treeName({ id: 'mk1abcDEF', name: 'Sửa lỗi Đăng nhập (#12)!' }), 'sua-loi-dang-nhap-12-cdef'.replace('cdef', 'bcdef'));
  assert.match(treeName({ id: 'x1y2z3', name: '日本' }), /^task-1y2z3$/);
  const card = { id: 'c', name: 'A' }, before = { folder: '/app' }, inTree = { folder: '/app/', tree: 'a-1' }, inPlace = { folder: '/app', tree: '' };
  assert.equal(treeIn(card, '/app'), undefined);
  assert.deepEqual([before, inTree, inPlace].map(r => placeFits(card, r)), [true, false, false]);
  const has = withTree(card, '/app/', 'a-1');
  assert.deepEqual([before, inTree, inPlace].map(r => placeFits(has, r)), [true, true, false]);
  assert.equal(placeFits(has, { ...inTree, treeFailed: true }), false);
  const folder = withInFolder(has, true);
  assert.deepEqual([before, inTree, inPlace].map(r => placeFits(folder, r)), [true, false, true]);
  const back = withInFolder(folder, false);
  assert.deepEqual([before, inTree, inPlace].map(r => placeFits(back, r)), [false, true, false], 'you asked for a worktree: a session in the folder ends');
  assert.equal(treeIn(withInFolder(withTree(card, '/plain', ''), false), '/plain'), undefined, 'asked for: tried again');
  assert.equal(placeFits(withoutTree(has, '/app'), inTree), false);
});

test('editorIn: agents in different worktrees of one folder don’t wait for each other', () => {
  const busy = runningNow([{ status: 'running', folder: '/app', cwd: '/app/.claude/worktrees/a-1', tree: 'a-1', level: 'edit', name: 'One' }]);
  assert.equal(editorIn(busy, '/app', 'a-1').name, 'One');
  assert.equal(editorIn(busy, '/app', 'b-2'), undefined);
  assert.equal(editorIn(busy, '/app'), undefined);
});
