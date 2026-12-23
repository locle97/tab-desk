import test from 'node:test';
import assert from 'node:assert/strict';
import { answerParts, canFix, chatPrompt, chatWait, defaultAgent, defaultEdit, levelFor, nextToSend, sessionFor, starters, syncChat, todoText, yesNo } from '../src/lib/chat.js';

const agents = [
  { id: 'assistant', name: 'Assistant', level: 'push' }, { id: 'investigator', name: 'Investigator', level: 'read' }, { id: 'ci-fixer', name: 'CI fixer', level: 'push' },
];
const item = (o = {}) => ({ id: 'i1', name: 'Checkout', folder: '/code/pay', todos: [], notes: [], ...o });
const run = (o = {}) => ({ id: 'r1', agentId: 'assistant', name: 'Assistant', status: 'done', sessionId: 's1', folder: '/code/pay', level: 'read', itemId: 'i1', chat: true, talk: true, created: 1, steps: [], answers: [], ...o });
const you = (o = {}) => ({ id: 'm1', at: 1, from: 'you', text: 'Why?', agentId: 'assistant', agentName: 'Assistant', edit: false, state: 'sent', runId: 'r1', ...o });
const answer = (n, text, o = {}) => ({ n, text, at: 10 * n, startedAt: 10 * n - 5, error: '', count: 1, steps: [{ kind: 'tool', text: 'Read a.js' }], level: 'read', ...o });

test('an answer is split into its text, its question and what to ask next', () => {
  const p = answerParts('It is **slow**.\n\nASK NEXT: Since when?\nASK NEXT: Which job?\nREMEMBER: Use Node 22.');
  assert.equal(p.body, 'It is **slow**.');
  assert.deepEqual(p.next, ['Since when?', 'Which job?']);
  assert.deepEqual(p.facts, ['Use Node 22.']);
  assert.equal(answerParts('I need a key.\n\nNEEDS YOU: Where is the key?').question, 'Where is the key?');
  assert.equal(yesNo('Should I push it?'), true);
  assert.equal(yesNo('Where should the key come from?'), false);
  assert.equal(typeof canFix(p), 'boolean');
});

test('answers land in the chat once, before what still waits', () => {
  const chat = { msgs: [you(), you({ id: 'm2', at: 20, text: 'And?', state: 'queued', runId: '' })], runs: ['r1'] };
  const got = syncChat(chat, item(), [run({ answers: [answer(1, 'Because.')], answered: 1 })], 30);
  assert.deepEqual(got.msgs.map(m => m.text), ['Why?', 'Because.', 'And?']);
  assert.equal(syncChat(got, item(), [run({ answers: [answer(1, 'Because.')], answered: 1 })], 31), got, 'nothing new changes nothing');
});

test('a message waits its turn, waits for a level change, and joins an agent that works', () => {
  const live = run({ status: 'running', level: 'read' });
  const ask = (m, r = [live]) => chatWait(m, { chat: { msgs: [you(), m], runs: ['r1'] }, item: item(), items: [item()], runs: r, agents });
  const next = you({ id: 'm2', state: 'queued', runId: '' });
  assert.equal(ask(next), null, 'joins the working turn');
  assert.equal(ask({ ...next, edit: true }).why, 'level');
  assert.equal(ask({ ...next, edit: true }, [run()]), null);
  const editor = run({ id: 'r9', agentId: 'ci-fixer', name: 'CI fixer', status: 'running', level: 'push', itemId: 'i2', chat: false });
  const waits = ask({ ...next, edit: true }, [run(), editor]);
  assert.equal(waits.why, 'folder');
  assert.match(waits.text, /CI fixer/);
  assert.equal(ask({ ...next, edit: true, anyway: true }, [run(), editor]), null);
  assert.equal(typeof nextToSend, 'function');
});

test('what an agent may do follows the switch, and stays as it was for a to-do', () => {
  assert.equal(levelFor(you(), agents[0]), 'read');
  assert.equal(levelFor(you({ edit: true }), agents[0]), 'push');
  assert.equal(levelFor(you({ edit: true }), agents[1]), 'edit');
  assert.equal(levelFor(you({ keep: true }), agents[0], run({ level: 'push' })), 'push');
  assert.equal(defaultEdit({ msgs: [you({ edit: true })] }, 'assistant', run()), true);
  assert.equal(defaultEdit({ msgs: [] }, 'investigator', null), false);
});

test('the chat goes on with its last agent, else the Assistant, in a session in the same folder', () => {
  assert.equal(defaultAgent({ msgs: [] }, agents).id, 'assistant');
  assert.equal(defaultAgent({ msgs: [you({ agentId: 'ci-fixer' })] }, agents).id, 'ci-fixer');
  const chat = { msgs: [you()], runs: ['r1'] };
  assert.equal(sessionFor(chat, item(), [run()], 'assistant')?.id, 'r1');
  assert.equal(sessionFor(chat, item({ folder: '/other' }), [run()], 'assistant'), null);
});

test('a new agent gets the tabs and what was said; one that goes on gets only what it missed', () => {
  const chat = { msgs: [you(), { id: 'r1:1', at: 10, from: 'agent', runId: 'r1', agentId: 'assistant', name: 'Assistant', text: 'It is the discount.', steps: [] }, you({ id: 'm2', at: 20, agentId: 'investigator', agentName: 'Investigator', text: 'Check that', runId: '', state: 'queued' })], runs: ['r1'] };
  const fresh = chatPrompt({ item: item(), msg: chat.msgs[2], chat }).text;
  assert.match(fresh, /^Check that\n[\s\S]*“Checkout”[\s\S]*# Said in this chat so far[\s\S]*It is the discount/);
  const again = you({ id: 'm3', at: 30, text: 'Go on', runId: '', state: 'queued' });
  const more = chatPrompt({ item: item(), msg: again, chat: { ...chat, msgs: [...chat.msgs, again] }, run: run() }).text;
  assert.match(more, /^Go on/);
  assert.doesNotMatch(more, /It is the discount/, 'it said that itself');
});

test('questions to start with come from the tabs', () => {
  const c = { prs: [{ repo: 'a/b', number: 7 }], runs: [], others: [] };
  assert.equal(starters(c)[0], 'Explain what #7 changes, and what to look at first');
  assert.equal(starters(c, { failing: () => true })[0], 'Why is the check on #7 failing?');
  assert.equal(starters({ prs: [], runs: [], others: [] }).length, 3);
});

test('an answer turned into a to-do keeps the line that says something', () => {
  assert.equal(todoText('Intro.\n\n## The **second** discount is wrong\n\nMore.'), 'The second discount is wrong');
  assert.equal(todoText('Done. Wrote the notes for it. More.'), 'Done. Wrote the notes for it.');
  assert.ok(todoText('word '.repeat(60)).length <= 140);
});
