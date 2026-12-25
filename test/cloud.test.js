// The rules for agents that run in the cloud: which branch, which session, and what they get.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBranch, branchTrouble, pushBranch, pickBranches, cloudWork, runningNow } from '../src/lib/work.js';
import { sessionFor, chatWait, syncChat } from '../src/lib/chat.js';
import { inWords } from '../src/lib/agent-runs.js';
import { cleanAgent, folderBusy, inCloud, mergeState } from '../src/lib/agents.js';

const info = { repo: 'acme/pay', def: 'main', branches: ['main', 'fix/retry', 'mine/wip', 'feat/cards'], here: { branch: 'mine/wip', ahead: 0, dirty: false } };
const pr = { head: 'fix/retry', state: 'open', repo: 'acme/pay', number: 7 };

test('an agent runs on this computer unless you say otherwise', () => {
  assert.equal(cleanAgent({ name: 'QA' }).where, 'local');
  assert.equal(inCloud(cleanAgent({ name: 'CI', where: 'cloud' })), true);
  assert.equal(cleanAgent({ name: 'CI', where: 'moon' }).where, 'local');
});

test('the branch it starts from: the open pull request’s, else the main one', () => {
  assert.equal(startBranch(pr, info), 'fix/retry');
  assert.equal(startBranch({ ...pr, state: 'merged' }, info), 'main');
  assert.equal(startBranch(null, info), 'main');
  assert.equal(startBranch(null, null), '');
});

test('a pull request whose branch it can’t start from asks you, instead of starting from the main one', () => {
  assert.equal(branchTrouble(pr, info), '');
  assert.equal(branchTrouble(null, info), '');
  assert.equal(branchTrouble({ ...pr, head: 'theirs', state: 'closed' }, info), '');
  assert.match(branchTrouble({ ...pr, head: 'theirs' }, info), /fork/);
  assert.match(branchTrouble({ ...pr, head: '', state: '' }, info), /doesn’t know the branch of pull request #7/);
});

test('it pushes to the pull request’s branch only when it started there', () => {
  const item = { id: 'abcde', name: 'Pay later' };
  assert.equal(pushBranch(item, 'fix/retry', pr), 'fix/retry');
  assert.match(pushBranch(item, 'main', pr), /^claude\/pay-later-\w{4}$/);
  assert.match(pushBranch(item, 'main', { ...pr, head: 'main' }), /^claude\//);
});

test('the likely branches come first, and every typed word counts', () => {
  assert.deepEqual(pickBranches(info, pr), ['fix/retry', 'main', 'mine/wip', 'feat/cards']);
  assert.deepEqual(pickBranches(info, pr, 'CARDS feat'), ['feat/cards']);
  assert.deepEqual(pickBranches(undefined, pr), []);
});

const agent = { id: 'a1', name: 'CI', where: 'cloud', level: 'push' };
const run = { id: 'r1', agentId: 'a1', itemId: 'i1', chatId: 'c1', chat: true, status: 'done', folder: '/pay', model: 'sonnet', created: 5, endedAt: 9, cloud: { id: 'session_1', branch: 'fix/retry', push: 'fix/retry' } };
const item = { id: 'i1', name: 'Pay' }, chat = { id: 'c1', since: 0, msgs: [] };

test('another branch or model is another session; an agent moved to the cloud doesn’t go on with its local one', () => {
  const find = o => sessionFor(chat, item, [run], 'a1', o)?.id;
  assert.equal(find({ cloud: true }), 'r1');
  assert.equal(find({ cloud: true, branch: 'fix/retry', model: 'sonnet' }), 'r1');
  assert.equal(find({ cloud: true, branch: 'main' }), undefined);
  assert.equal(find({ cloud: true, model: 'opus' }), undefined);
  assert.equal(find(), undefined);
  assert.equal(sessionFor(chat, item, [{ ...run, cloud: undefined, sessionId: 's' }], 'a1', { cloud: true }), null);
});

test('messages to the cloud don’t wait for the agents here', () => {
  const msg = { id: 'm1', at: 1, from: 'you', agentId: 'a1', text: 'x', edit: true, state: 'queued' };
  const busy = Array.from({ length: 9 }, (_, i) => ({ id: `b${i}`, agentId: 'z', itemId: 'q', status: 'running', folder: '/pay', level: 'push' }));
  assert.equal(chatWait(msg, { chat: { ...chat, msgs: [msg] }, item, runs: busy, agents: [agent] }), null);
  assert.ok(chatWait(msg, { chat: { ...chat, msgs: [msg] }, item, runs: busy, agents: [{ ...agent, where: 'local' }] }));
});

test('a local agent gets the branch the newest cloud agent of the card pushes to', () => {
  const looked = { ...run, id: 'r2', endedAt: 20, cloud: { ...run.cloud, push: '' } }, newer = { ...run, id: 'r3', endedAt: 12, cloud: { ...run.cloud, push: 'claude/pay' } };
  assert.equal(cloudWork([run, looked, newer], 'i1', '/pay/'), 'claude/pay');
  assert.equal(cloudWork([run], 'i2', '/pay'), '');
  assert.equal(cloudWork([run], 'i1', '/other'), '');
});

test('files that go with a message are written into it, as far as there’s room', () => {
  const t = 'Read tabdesk-file:chat.md and tabdesk-file:a.png';
  const out = inWords(t, [{ name: 'chat.md', text: 'hello' }, { name: 'a.png', data: 'x' }]);
  assert.equal(out, 'Read “chat.md”, below and an image that isn’t available in the cloud\n\n# chat.md\nhello');
  const long = inWords(t, [{ name: 'chat.md', text: `${'a'.repeat(5000)}END` }], 1500);
  assert.ok(long.length <= 1500 && long.endsWith('END'));
});

test('a cloud agent at work takes no place here, and its answers say where they come from', () => {
  const live = { ...run, status: 'running', cwd: '/home/user/pay', level: 'push' };
  assert.deepEqual([runningNow([live]), folderBusy([live], '/pay')], [[], []]);
  assert.equal(mergeState({ id: 'r1' }, { status: 'done', cloud: run.cloud }).cloud.branch, 'fix/retry');
  const { msgs } = syncChat({ ...chat, msgs: [{ id: 'm', at: 1, from: 'you', state: 'sent', runId: 'r1', agentId: 'a1' }] }, item, [{ ...run, cloud: { ...run.cloud, url: 'https://claude.ai/code/session_1' }, answers: [{ n: 1, at: 9, text: 'Hi', steps: [] }] }], 10);
  assert.deepEqual(msgs[1].cloud, { url: 'https://claude.ai/code/session_1', branch: 'fix/retry' });
});
