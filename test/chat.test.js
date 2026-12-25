import test from 'node:test';
import assert from 'node:assert/strict';
import { answerParts, canFix, chatLine, chatUsage, findChats, MAX_MSGS, runsOfChat, switchChat, canResolve, chatResolved, resolveChats, toResolve, unresolveChats, unheard, chatPrompt, chatWait, defaultAgent, defaultEdit, defaultModel, levelFor, modelFor, nextToSend, sessionFor, starters, syncChat, yesNo } from '../src/lib/chat.js';

const agents = [
  { id: 'assistant', name: 'Assistant', level: 'push' }, { id: 'investigator', name: 'Investigator', level: 'read' }, { id: 'ci-fixer', name: 'CI fixer', level: 'push' },
];
const item = (o = {}) => ({ id: 'i1', name: 'Checkout', folder: '/code/pay', ...o });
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

test('what an agent may do follows the switch, and stays as it was for an agent you delegated to', () => {
  assert.equal(levelFor(you(), agents[0]), 'read');
  assert.equal(levelFor(you({ edit: true }), agents[0]), 'push');
  assert.equal(levelFor(you({ edit: true }), agents[1]), 'edit');
  assert.equal(levelFor(you({ keep: true }), agents[0], run({ level: 'push' })), 'push');
  assert.equal(defaultEdit({ msgs: [you({ edit: true })] }, agents[0], run()), true);
  assert.equal(defaultEdit({ msgs: [you({ edit: false })] }, agents[0], null), false, 'as you left it');
  assert.equal(defaultEdit({ msgs: [] }, agents[0], null), true, 'a new chat may change files');
  assert.equal(defaultEdit({ msgs: [] }, agents[1], null), false, 'an agent set up as read only starts that way');
});

test('a new chat starts on the agent’s model, and what you pick stays for that agent in that chat', () => {
  const a = { ...agents[0], model: 'sonnet' }, used = run({ model: 'opus' });
  assert.equal(defaultModel({ msgs: [] }, a, null), 'sonnet');
  assert.equal(defaultModel({ msgs: [you()] }, a, used), 'opus', 'a chat from before you could pick goes on as it was');
  assert.equal(defaultModel({ msgs: [you({ model: 'haiku' }), you({ agentId: 'ci-fixer', model: 'opus' })] }, a, used), 'haiku');
  assert.equal(modelFor(you({ model: 'haiku' }), a, used), 'haiku');
  assert.equal(modelFor(you(), a, used), 'opus');
  assert.equal(modelFor(you(), a, null), 'sonnet');
  const live = run({ status: 'running', model: 'sonnet' }), next = you({ id: 'm2', state: 'queued', runId: '' });
  const wait = model => chatWait({ ...next, model }, { chat: { msgs: [you()], runs: ['r1'] }, item: item(), runs: [live], agents });
  assert.equal(wait('sonnet'), null, 'joins the answer');
  assert.equal(wait('opus').why, 'model');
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

const ans = (id, runId, name, text, o = {}) => ({ id, at: 10, from: 'agent', runId, agentId: name.toLowerCase(), name, text, steps: [], ...o });

test('an answer given while another agent was still working reaches it with the next message', () => {
  // The Investigator (r2) answered between the Assistant's (r1) question and its answer.
  const msgs = [you(), you({ id: 'm2', agentId: 'investigator', agentName: 'Investigator', runId: 'r2' }), ans('r2:1', 'r2', 'Investigator', 'Since Monday.'), ans('r1:1', 'r1', 'Assistant', 'The discount.'), you({ id: 'm3', text: 'And now?', state: 'queued', runId: '' })];
  const p = chatPrompt({ item: item(), msg: msgs[4], chat: { msgs, heard: { r1: [] } }, run: run() });
  assert.match(p.text, /Investigator: Since Monday\./);
  assert.doesNotMatch(p.text, /The discount\./);
  assert.deepEqual(p.heard, ['m2', 'r2:1']);
  assert.equal(p.got, null);
  assert.deepEqual(unheard({ msgs, heard: { r1: ['m2', 'r2:1'] } }, run(), 'm3'), [], 'told once');
  assert.equal(unheard({ msgs }, run({ chat: false }), 'm3').length, 2, 'one you delegated to was told nothing yet');
});

test('a new agent gets the whole chat: a long one as a file, with the images in it', () => {
  const long = 'word '.repeat(2000).trim(), pic = { id: 'p1', ext: 'png', w: 10, h: 10 };
  const msgs = [you({ images: [pic] }), ans('r1:1', 'r1', 'Assistant', long), you({ id: 'm2', agentId: 'investigator', agentName: 'Investigator', text: '', images: [{ ...pic, id: 'p2', ext: 'jpg' }], about: { url: 'https://a.b/c', title: 'Cart', quote: 'Total 80' }, state: 'queued', runId: '' })];
  const p = chatPrompt({ item: item(), msg: msgs[2], chat: { msgs } });
  assert.match(p.text, /^Look at the image\.\n\n# The page I mean\n“Cart” https:\/\/a\.b\/c\nThe words I marked there:\n> Total 80/);
  assert.match(p.text, /tabdesk-file:chat\.md/);
  assert.ok(p.text.length < 8000);
  assert.deepEqual(p.files.map(f => [f.name, !!f.show]), [['p2.jpg', true], ['p1.png', false], ['chat.md', false]]);
  assert.ok(p.files[2].text.includes(long), 'nothing cut');
  assert.match(p.files[2].text, /tabdesk-file:p1\.png/);
  assert.deepEqual(p.got, { msgs: 2, images: 1, tabs: 0, again: false });
  assert.equal(chatPrompt({ item: item(), msg: you({ id: 'm9' }), chat: { msgs: msgs.slice(0, 2) } }).got.again, true);
  assert.deepEqual(chatPrompt({ item: item(), msg: you(), chat: { msgs: [] } }).got, { msgs: 0, images: 0, tabs: 0, again: false }, 'the first agent on a card without context too');
});

test('a new chat keeps the old one, and going back to it brings its agents along', () => {
  const runs = [run(), run({ id: 'r2', chatId: 'b', created: 60 }), run({ id: 't1', chat: false, created: 150 })];
  const a = { id: 'a', since: 0, msgs: [you(), ans('r1:1', 'r1', 'Assistant', 'Hi', { steps: [{ kind: 'tool', text: 'x' }] })] };
  let s = switchChat({ now: a, old: [] }, '', 50);
  assert.deepEqual([s.now.msgs.length, s.old.length, s.old[0].closed, s.old[0].msgs[1].steps.length], [0, 1, true, 0]);
  assert.equal(switchChat(s, '', 55).old.length, 1, 'an empty chat isn’t kept');
  s = { ...s, now: { ...s.now, id: 'b', msgs: [you({ id: 'm5', runId: 'r2' })] } };
  assert.deepEqual(runsOfChat(s.now, item(), runs).map(r => r.id), ['r2', 't1']);
  s = switchChat(s, 'a', 100);
  assert.deepEqual([s.now.id, s.now.closed, s.now.reopened, s.old.map(c => c.id)], ['a', undefined, 100, ['b']]);
  assert.deepEqual(runsOfChat(s.now, item(), runs).map(r => r.id), ['r1', 't1'], 'its own agents, and runs delegated from now on');
  assert.deepEqual(runsOfChat(s.old[0], item(), runs).map(r => r.id), ['r2']);
  assert.equal(sessionFor(s.now, item(), runs.slice(0, 2), 'assistant').id, 'r1');
  assert.equal(switchChat(s, 'gone').now, s.now);
});

test('the history is found by any words said, with or without accents', () => {
  const a = { id: 'a', msgs: [you({ text: 'Giá có **đúng** không?' }), ans('r1:1', 'r1', 'Assistant', 'The total is rounded once at the end.')] };
  const b = { id: 'b', msgs: [you({ at: 90, text: 'Other' })] };
  assert.deepEqual(findChats([a, b, { id: 'c', msgs: [] }]).map(c => c.id), ['b', 'a']);
  assert.deepEqual(findChats([a, b], 'dung ROUNDED').map(c => c.id), ['a']);
  assert.deepEqual(findChats([a, b], 'nothing'), []);
  assert.deepEqual(chatLine(a), { id: 'a', title: 'Giá có đúng không?', snip: 'The total is rounded once at the end.', at: 10, who: ['Assistant'] });
});

test('a very long chat drops its oldest messages for good', () => {
  const msgs = Array.from({ length: MAX_MSGS }, (_, i) => you({ id: `x${i}`, at: 100 + i, runId: 'r9' }));
  const r = run({ answers: [answer(1, 'Old', { at: 50 }), answer(2, 'New', { at: 1000 })] });
  const got = syncChat({ msgs: [you({ at: 40 }), ans('r1:1', 'r1', 'Assistant', 'Old', { at: 50 }), ...msgs] }, item(), [r], 2000);
  assert.equal(got.msgs.length, MAX_MSGS);
  assert.equal(got.msgs.at(-1).text, 'New');
  assert.equal(syncChat(got, item(), [r], 2001), got);
});

test('a finished chat can be resolved, not one that works or has a message on its way', () => {
  const c = { id: 'a', since: 0, msgs: [you(), ans('r1:1', 'r1', 'Assistant', 'Hi')] };
  assert.equal(canResolve(c, item(), [run()]), true);
  assert.equal(canResolve(c, item(), [run({ status: 'needs_you' })]), true);
  assert.equal(canResolve(c, item(), [run({ status: 'running' })]), false);
  assert.equal(canResolve({ ...c, msgs: [...c.msgs, you({ id: 'm2', at: 20, state: 'queued' })] }, item(), [run()]), false);
  assert.equal(canResolve({ ...c, msgs: [you()] }, item(), [run({ status: 'stopped' })]), false);
  assert.equal(canResolve({ ...c, resolved: 50 }, item(), [run()]), false);
  assert.equal(chatResolved({ ...c, resolved: 50, msgs: [...c.msgs, you({ id: 'm3', at: 60 })] }), false, 'writing in it opens it again');
});

test('resolving clears what is finished on the card, and leaves what works or asks elsewhere', () => {
  const now = { id: 'a', since: 0, msgs: [you(), ans('r1:1', 'r1', 'Assistant', 'Hi')] };
  const old = [{ id: 'b', closed: true, msgs: [you({ id: 'm2', runId: 'r2' }), ans('r2:1', 'r2', 'Investigator', 'Which one?')] }, { id: 'c', closed: true, msgs: [you({ id: 'm3', runId: 'r3' }), ans('r3:1', 'r3', 'CI fixer', 'Done')] }];
  const it = item();
  const runs = [run({ chatId: 'a' }), run({ id: 'r2', chatId: 'b', status: 'needs_you' }), run({ id: 'r3', chatId: 'c' }), run({ id: 'r4', chatId: 'd', status: 'running' }), run({ id: 'r5', chatId: 'e', resolvedAt: 9, endedAt: 5 })];
  assert.deepEqual(toResolve({ now, old }, it, runs), { runs: ['r1', 'r2', 'r3'], chats: ['a', 'b', 'c'] });
  assert.deepEqual(toResolve({ now, old }, it, runs, { only: 'a' }), { runs: ['r1', 'r3'], chats: ['a', 'c'] }, 'a question in another chat still waits');
  const s = resolveChats({ now, old }, ['a', 'c'], 100);
  assert.deepEqual([s.now.msgs.length, s.old.map(c => [c.id, chatResolved(c)])], [0, [['a', true], ['b', false], ['c', true]]]);
  const back = unresolveChats(s, ['a', 'c'], now);
  assert.deepEqual([back.now, back.old.map(c => [c.id, chatResolved(c)])], [now, [['b', false], ['c', false]]]);
  const busy = unresolveChats({ ...s, now: { ...s.now, msgs: [you()] } }, ['a', 'c'], now);
  assert.deepEqual([busy.now.msgs.length, busy.old.map(c => c.id)], [1, ['a', 'b', 'c']], 'what you wrote since stays open');
});

test('what a chat has cost, and how full the context of the agent you write to is', () => {
  const chat = { id: 'c1', msgs: [you(), you({ id: 'm2', runId: 'r2', agentId: 'ci-fixer' }), { id: 'gone:1', from: 'agent', runId: 'gone', cost: 0.05, steps: [] }] };
  const runs = [run({ costUsd: 0.4, context: 48000, window: 200000 }), run({ id: 'r2', agentId: 'ci-fixer', name: 'CI fixer', costUsd: 0.1, context: 9000 }), run({ id: 'r3', itemId: 'other', costUsd: 9 })];
  const u = chatUsage(chat, item(), runs, 'assistant');
  assert.ok(Math.abs(u.cost - 0.55) < 1e-9, 'a run that is no longer kept still counts, by its answers');
  assert.deepEqual(u.now, { name: 'Assistant', context: 48000, window: 200000, full: 0.24 });
  assert.deepEqual(chatUsage(chat, item(), runs, 'ci-fixer').now, { name: 'CI fixer', context: 9000, window: 0, full: 0 }, 'no window before its first answer');
  assert.equal(chatUsage(chat, item(), runs, 'investigator').now, null, 'an agent that isn’t in the chat yet has read nothing');
  assert.deepEqual(chatUsage({ msgs: [] }, item(), [], 'assistant'), { cost: 0, now: null, run: null });
  assert.equal(u.run.agentId, 'assistant', 'the session to open in a terminal is the one of the agent you write to');
  assert.equal(chatUsage(chat, item(), runs, 'investigator').run, null);
  assert.equal(syncChat({ msgs: [you()] }, item(), [run({ answers: [answer(1, 'Hi', { cost: 0.4 })] })], 30).msgs.at(-1).cost, 0.4);
});

test('syncChat: how large an agent’s first input was stays with the message that started it', () => {
  const chat = { msgs: [you({ id: 'm1', runId: 'r1', got: { msgs: 2, images: 0, tabs: 1, again: false } }), you({ id: 'm2', runId: 'r1' })] };
  assert.equal(syncChat(chat, item(), [run({ status: 'running' })], 30), chat, 'not known yet');
  const got = syncChat(chat, item(), [run({ status: 'running', firstInput: 14200 })], 30);
  assert.equal(got.msgs[0].got.tokens, 14200);
  assert.equal(got.msgs[1].got, undefined);
  assert.equal(syncChat(got, item(), [], 31), got, 'kept once the run is gone');
  assert.equal(syncChat(got, item(), [run({ status: 'running', firstInput: 14200 })], 31), got);
});
